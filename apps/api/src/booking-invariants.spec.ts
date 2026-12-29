import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { DateTime, Settings } from 'luxon';
import { connectDatabase } from './lib/db.js';
import { redis } from './lib/redis.js';
import { jobsQueue, queueConnection } from './lib/queue.js';
import { SlotModel } from './modules/slots/slots.model.js';
import { ServiceModel } from './modules/services/services.model.js';
import { BookingModel } from './modules/bookings/bookings.model.js';
import { BusinessModel } from './modules/tenants/tenants.model.js';
import { ResourceModel } from './modules/resources/resources.model.js';
import { ProviderAvailabilityModel } from './modules/availability/availability.model.js';
import { WaitlistEntryModel } from './modules/waitlist/waitlist.model.js';
import {
  claimSlot, confirmAvailableSlot, confirmHeldSlot, reserveSlotForWaitlist,
  rescheduleConfirmedSlots, generateWeeklySlots, getPublicAvailabilityBuckets
} from './modules/slots/slots.service.js';
import { createWalkInBooking, confirmCustomerBooking, isBookingReminderCurrent } from './modules/bookings/bookings.service.js';
import { notifyNextWaitlistEntry, expireWaitlistEntry } from './modules/waitlist/waitlist.service.js';
import { createAvailability } from './modules/availability/availability.service.js';

const id = () => new mongoose.Types.ObjectId().toString();
async function fixture(datetime = new Date(Date.now() + 2 * 3600000)) {
  const businessId=id(), providerId=id(), serviceId=id();
  await ServiceModel.create({_id:serviceId,businessId,name:'Test service',durationMinutes:30,price:0,isActive:true});
  const slot=await SlotModel.create({businessId,providerId,providerType:'staff',serviceId,datetime,durationMinutes:30,unitIndex:0,status:'available'});
  return {businessId,providerId,serviceId,datetime,slotId:String(slot._id)};
}
const customer = {name:'Test customer',contactType:'phone' as const,contact:'0123456789'};
async function resourceFixture(){
  const business=await BusinessModel.create({name:'Regression business',slug:'test-'+id(),ownerId:id(),timezone:'UTC',cancellationCutoffMinutes:60});
  const businessId=String(business._id);
  const resource=await ResourceModel.create({businessId,name:'Room',type:'room',capacity:1,status:'active'});
  const providerId=String(resource._id);
  const services=await ServiceModel.create([
    {businessId,name:'Service A',durationMinutes:30,price:0,isActive:true},
    {businessId,name:'Service B',durationMinutes:30,price:0,isActive:true}
  ]);
  const [serviceId,otherServiceId]=services.map(s=>String(s._id));
  const dayOfWeek=DateTime.utc().plus({days:1}).weekday%7;
  return {businessId,providerId,providerType:'resource' as const,serviceId,otherServiceId,dayOfWeek};
}

describe('Booking invariants (isolated Mongo replica set and Redis)', () => {
  before(async()=>{
    assert.equal(process.env.NODE_ENV,'test','Use only an isolated test environment');
    assert.match(process.env.MONGODB_URI ?? /./.source, /^mongodb:\/\/(?:127\.0\.0\.1|localhost):\d+\/atomicqueue_test/i);
    assert.match(process.env.REDIS_URL ?? '', /^redis:\/\/(?:127\.0\.0\.1|localhost):\d+(?:\/\d+)?$/);
    await connectDatabase();
    await Promise.all([SlotModel.init(),ServiceModel.init(),BookingModel.init(),BusinessModel.init(),ResourceModel.init(),ProviderAvailabilityModel.init(),WaitlistEntryModel.init()]);
  });
  after(async()=>{
    await jobsQueue.close();
    queueConnection.disconnect();
    redis.disconnect();
    await mongoose.disconnect();
  });

  test('reject expired hold even before sweeper runs', async()=>{
    const f=await fixture(), holdVersion=id();
    await SlotModel.updateOne({_id:f.slotId},{$set:{status:'held',holdVersion,heldBySessionId:'expired',heldUntil:new Date(Date.now()-20000)}});
    const session=await mongoose.startSession();
    try{
      const confirmed=await session.withTransaction(()=>confirmHeldSlot(f.slotId,f.businessId,holdVersion,session));
      assert.equal(confirmed,false,'an expired hold cannot confirm');
      assert.equal((await SlotModel.findById(f.slotId).lean())?.status,'held');
    }finally{await session.endSession();}
  });
  test('past slot cannot be held or walk-in booked', async()=>{
    const f=await fixture(new Date(Date.now()-3600000));
    const hold=await claimSlot(f.businessId,f.providerId,'staff',f.serviceId,f.datetime,'past');
    const direct=await confirmAvailableSlot(f.businessId,f.providerId,'staff',f.serviceId,f.datetime);
    assert.equal(hold.ok,false);
    assert.equal(direct,null);
    assert.equal((await SlotModel.findById(f.slotId).lean())?.status,'available');
  });
  test('walk-in insert failure rolls back confirmed slot', async()=>{
    const f=await fixture();
    // Simulate a deterministic insert failure using the real unique confirmed-booking constraint.
    await BookingModel.create({businessId:f.businessId,slotId:f.slotId,customer,createdBy:'test',status:'confirmed'});
    await assert.rejects(()=>createWalkInBooking({...f,providerType:'staff',customer,createdBy:'staff-test'}));
    assert.equal((await SlotModel.findById(f.slotId).lean())?.status,'available','slot update rolled back after duplicate booking failure');
  });
  test('walk-in success commits both booking and slot', async()=>{
    const f=await fixture();
    const r=await createWalkInBooking({...f,providerType:'staff',customer,createdBy:'staff-test'});
    assert.equal((await SlotModel.findById(f.slotId).lean())?.status,'confirmed');
    assert.equal((await BookingModel.findById(r.bookingId).lean())?.slotId,f.slotId);
  });
  test('reservation cannot be overwritten or bypassed by walk-in', async()=>{
    const f=await fixture();
    assert.equal(await reserveSlotForWaitlist(f.businessId,f.slotId,id(),'token-first'),true);
    const second=await reserveSlotForWaitlist(f.businessId,f.slotId,id(),'token-second');
    const walkIn=await confirmAvailableSlot(f.businessId,f.providerId,'staff',f.serviceId,f.datetime);
    assert.equal(second,false,'second reservation must not overwrite initial reservation');
    assert.equal(walkIn,null,'direct booking must respect reservation');
    assert.equal((await SlotModel.findById(f.slotId).lean())?.reservedForWaitlistToken,'token-first');
  });
  test('rescheduling cannot consume a reserved slot or a past slot', async()=>{
    const old=await fixture();
    await SlotModel.updateOne({_id:old.slotId},{$set:{status:'confirmed'}});
    const reserved=await SlotModel.create({...old,_id:id(),datetime:new Date(Date.now()+3*3600000),providerType:'staff',durationMinutes:30,unitIndex:0,status:'available'});
    await reserveSlotForWaitlist(old.businessId,String(reserved._id),id(),'reserved');
    const past=await SlotModel.create({...old,_id:id(),datetime:new Date(Date.now()-3600000),providerType:'staff',durationMinutes:30,unitIndex:0,status:'available'});
    const session=await mongoose.startSession();
    try {
      let result=await session.withTransaction(()=>rescheduleConfirmedSlots(old.businessId,old.slotId,old.providerId,'staff',old.serviceId,reserved.datetime,session));
      assert.equal(result,null);
      result=await session.withTransaction(()=>rescheduleConfirmedSlots(old.businessId,old.slotId,old.providerId,'staff',old.serviceId,past.datetime,session));
      assert.equal(result,null);
    } finally{await session.endSession();}
  });
  test('confirming reserved slot changes notified waitlist entry to converted',async()=>{
    const f=await fixture();
    const entry=await WaitlistEntryModel.create({businessId:f.businessId,customer:{name:'Waitlisted',contact:'customer@example.invalid'},desiredServiceId:f.serviceId,status:'notified',notifiedAt:new Date()});
    assert.equal(await reserveSlotForWaitlist(f.businessId,f.slotId,String(entry._id),'reserved-token'),true);
    const claimed=await claimSlot(f.businessId,f.providerId,'staff',f.serviceId,f.datetime,'reserved-session','reserved-token');
    assert.equal(claimed.ok,true);
    await confirmCustomerBooking({...f,providerType:'staff',sessionId:'reserved-session',customer});
    assert.equal((await WaitlistEntryModel.findById(entry._id).lean())?.status,'converted');
    assert.equal((await SlotModel.findById(f.slotId).lean())?.reservedForWaitlistEntryId,undefined);
  });
  test('same provider cannot define overlapping availability windows',async()=>{
    const f=await resourceFixture();
    const a=await createAvailability({...f,weeklyWindows:[{dayOfWeek:f.dayOfWeek,startTime:'09:00',endTime:'09:30'}]});
    assert.equal(a.ok,true);
    const b=await createAvailability({...f,serviceId:f.otherServiceId,weeklyWindows:[{dayOfWeek:f.dayOfWeek,startTime:'09:15',endTime:'09:45'}]});
    assert.equal(b.ok,false,'overlapping windows should be rejected');
    const c=await createAvailability({...f,serviceId:f.otherServiceId,weeklyWindows:[{dayOfWeek:f.dayOfWeek,startTime:'09:30',endTime:'10:00'}]});
    assert.equal(c.ok,true,'adjacent windows should remain valid');
  });
  test('generation does not create overlapping units from old invalid templates',async()=>{
    const f=await resourceFixture();
    await ProviderAvailabilityModel.create([
      {...f,weeklyWindows:[{dayOfWeek:f.dayOfWeek,startTime:'09:00',endTime:'09:30'}]},
      {...f,serviceId:f.otherServiceId,weeklyWindows:[{dayOfWeek:f.dayOfWeek,startTime:'09:15',endTime:'09:45'}]}
    ]);
    await generateWeeklySlots(f.businessId,{days:2});
    const slots=await SlotModel.find({businessId:f.businessId,providerId:f.providerId}).sort({datetime:1}).lean();
    assert.equal(slots.length,1,'only one non-overlapping appointment unit should exist');
  });

  test('rolling generation catches up after a new day without duplicating or replacing existing slots', async()=>{
    const oldNow=Settings.now;
    const monday=Date.parse('2030-02-13T04:00:00Z');
    Settings.now=()=>monday;
    try {
      const f=await resourceFixture();
      await BusinessModel.updateOne({_id:f.businessId},{$set:{timezone:'Asia/Kolkata'}});
      await ProviderAvailabilityModel.create({...f,weeklyWindows:Array.from({length:7},(_,dayOfWeek)=>({dayOfWeek,startTime:'09:00',endTime:'10:00'}))});
      // Two startup/recurring invocations racing on the same schedule.
      await Promise.all([generateWeeklySlots(f.businessId),generateWeeklySlots(f.businessId)]);
      const before=await SlotModel.find({businessId:f.businessId}).sort({datetime:1}).lean();
      assert.equal(before.length,12); // Today's two starts are already elapsed/equal.
      assert.ok(before.every(s=>s.datetime.getTime()>monday));
      assert.equal(before[0].datetime.toISOString(),'2030-02-14T03:30:00.000Z');
      const [held,confirmed,reserved]=before;
      await SlotModel.updateOne({_id:held._id},{$set:{status:'held',holdVersion:'fixture-hold',heldBySessionId:'rolling-fixture-session',heldUntil:new Date(monday+60000)}});
      await SlotModel.updateOne({_id:confirmed._id},{$set:{status:'confirmed'}});
      await SlotModel.updateOne({_id:reserved._id},{$set:{reservedForWaitlistEntryId:id(),reservedForWaitlistToken:'fixture-reservation'}});
      Settings.now=()=>monday+86400000;
      await generateWeeklySlots(f.businessId);
      const after=await SlotModel.find({businessId:f.businessId}).lean();
      assert.equal(after.length,14,'only the new horizon day gets two additional units');
      const previousIds=new Set(before.map(x=>String(x._id)));
      assert.equal(after.filter(x=>!previousIds.has(String(x._id))).length,2);
      assert.ok(after.filter(x=>!previousIds.has(String(x._id))).every(x=>x.datetime.getTime()>Settings.now()));
      assert.equal(after.find(x=>String(x._id)===String(held._id))?.status,'held');
      assert.equal(after.find(x=>String(x._id)===String(held._id))?.holdVersion,'fixture-hold');
      assert.equal(after.find(x=>String(x._id)===String(confirmed._id))?.status,'confirmed');
      assert.equal(after.find(x=>String(x._id)===String(reserved._id))?.reservedForWaitlistToken,'fixture-reservation');
      await ServiceModel.updateOne({_id:f.serviceId},{$set:{isActive:false}});
      Settings.now=()=>monday+2*86400000;
      await generateWeeklySlots(f.businessId);
      assert.equal(await SlotModel.countDocuments({businessId:f.businessId}),14,'inactive service cannot generate new slots');
    } finally { Settings.now=oldNow; }
  });

  test('public availability hides reserved capacity; token holder sees it',async()=>{
    const f=await fixture();
    await reserveSlotForWaitlist(f.businessId,f.slotId,id(),'private-token');
    const [anon]=await getPublicAvailabilityBuckets(f.businessId);
    const [owner]=await getPublicAvailabilityBuckets(f.businessId,{waitlistToken:'private-token'});
    const [wrong]=await getPublicAvailabilityBuckets(f.businessId,{waitlistToken:'other-token'});
    assert.equal(anon.remaining,0);assert.equal(anon.reservedForYou,false);
    assert.equal(owner.remaining,1);assert.equal(owner.reservedForYou,true);
    assert.equal(wrong.remaining,0);assert.equal(wrong.reservedForYou,false);
  });
  test('two concurrent waitlist notifications reserve one FIFO candidate only',async()=>{
    const f=await fixture();
    const first=await WaitlistEntryModel.create({businessId:f.businessId,customer:{name:'First',contact:'test-first@example.invalid'},desiredServiceId:f.serviceId,status:'waiting',createdAt:new Date(Date.now()-20_000)});
    const second=await WaitlistEntryModel.create({businessId:f.businessId,customer:{name:'Second',contact:'test-second@example.invalid'},desiredServiceId:f.serviceId,status:'waiting',createdAt:new Date(Date.now()-10_000)});
    await Promise.all([notifyNextWaitlistEntry(f.businessId,f.slotId),notifyNextWaitlistEntry(f.businessId,f.slotId)]);
    assert.equal((await SlotModel.findById(f.slotId).lean())?.reservedForWaitlistEntryId,String(first._id));
    assert.equal((await WaitlistEntryModel.findById(first._id).lean())?.status,'notified');
    assert.equal((await WaitlistEntryModel.findById(second._id).lean())?.status,'waiting');
  });
  test('waitlist expiry cannot invalidate a valid customer hold',async()=>{
    const f=await fixture();
    const entry=await WaitlistEntryModel.create({businessId:f.businessId,customer:{name:'First',contact:'test-first@example.invalid'},desiredServiceId:f.serviceId,status:'notified',notifiedAt:new Date(Date.now()-16*60_000)});
    const entryId=String(entry._id);
    await reserveSlotForWaitlist(f.businessId,f.slotId,entryId,'expiry-test');
    await claimSlot(f.businessId,f.providerId,'staff',f.serviceId,f.datetime,'expiry-session','expiry-test');
    assert.equal(await expireWaitlistEntry(entryId),false);
    assert.equal((await WaitlistEntryModel.findById(entryId).lean())?.status,'notified');
    assert.equal((await SlotModel.findById(f.slotId).lean())?.reservedForWaitlistEntryId,entryId);
  });
  test('reminder guard drops cancelled bookings and old schedule versions',async()=>{
    const f=await fixture();
    const r=await createWalkInBooking({...f,providerType:'staff',customer,createdBy:'staff-test'});
    assert.equal(await isBookingReminderCurrent(r.bookingId,f.slotId,0),true);
    await BookingModel.updateOne({_id:r.bookingId},{$inc:{reminderVersion:1}});
    assert.equal(await isBookingReminderCurrent(r.bookingId,f.slotId,0),false);
    assert.equal(await isBookingReminderCurrent(r.bookingId,f.slotId,1),true);
    await BookingModel.updateOne({_id:r.bookingId},{$set:{status:'cancelled'}});
    assert.equal(await isBookingReminderCurrent(r.bookingId,f.slotId,1),false);
  });
});

