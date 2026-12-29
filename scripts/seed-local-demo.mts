/**
 * Local-only showcase seed. Never point it at a real database.
 * Explicitly opt in with NODE_ENV=test and a fresh localhost atomicqueue_demo* DB.
 */
const uri = process.env.MONGODB_URI ?? '';
if (process.env.NODE_ENV !== 'test' ||
    !/^mongodb:\/\/(?:127\.0\.0\.1|localhost):\d+\/atomicqueue_demo(?:_[a-z0-9]+)?(?:\?|$)/i.test(uri) ||
    !/^redis:\/\/(?:127\.0\.0\.1|localhost):\d+(?:\/\d+)?$/.test(process.env.REDIS_URL ?? '')) {
  throw new Error('Demo seeding requires an isolated atomicqueue_demo* localhost database and Redis');
}
const { default: mongoose } = await import('mongoose');
const { connectDatabase } = await import('../apps/api/src/lib/db.js');
const { redis } = await import('../apps/api/src/lib/redis.js');
const { jobsQueue, queueConnection } = await import('../apps/api/src/lib/queue.js');
const { signupOwner } = await import('../apps/api/src/modules/auth/auth.service.js');
const { UserModel } = await import('../apps/api/src/modules/auth/auth.model.js');
const { BusinessModel } = await import('../apps/api/src/modules/tenants/tenants.model.js');
const { ResourceModel } = await import('../apps/api/src/modules/resources/resources.model.js');
const { ServiceModel } = await import('../apps/api/src/modules/services/services.model.js');
const { ProviderAvailabilityModel } = await import('../apps/api/src/modules/availability/availability.model.js');
const { SlotModel } = await import('../apps/api/src/modules/slots/slots.model.js');
const { generateWeeklySlots } = await import('../apps/api/src/modules/slots/slots.service.js');
const { createWalkInBooking } = await import('../apps/api/src/modules/bookings/bookings.service.js');

const password = 'AtomicQueueDemo!2026';
const examples = [
  {
    name: 'Cedar Wellness Studio', email: 'cedar@example.invalid', owner: 'Cedar Desk',
    offerings: [
      { name: 'Initial consultation', duration: 30, price: 35, provider: 'Consultation room', capacity: 1 },
      { name: 'Follow-up appointment', duration: 30, price: 25, provider: 'Treatment room', capacity: 1 },
    ],
  },
  {
    name: 'Northline Learning Lab', email: 'northline@example.invalid', owner: 'Northline Desk',
    offerings: [
      { name: 'One-to-one tutoring', duration: 60, price: 24, provider: 'Study room', capacity: 1 },
      { name: 'Assessment workshop', duration: 30, price: 18, provider: 'Workshop desks', capacity: 3 },
    ],
  },
  {
    name: 'Slate Meeting Rooms', email: 'slate@example.invalid', owner: 'Slate Desk',
    offerings: [
      { name: 'Shared desk', duration: 60, price: 12, provider: 'Main workspace', capacity: 4 },
      { name: 'Private meeting room', duration: 60, price: 28, provider: 'Meeting room A', capacity: 1 },
    ],
  },
];
try {
  await connectDatabase();
  await Promise.all([UserModel.init(), BusinessModel.init(), ResourceModel.init(), ServiceModel.init(), SlotModel.init()]);
  if (await BusinessModel.exists({})) throw new Error('Demo DB is not empty; refusing to overwrite or duplicate existing data');
  for (const example of examples) {
    const owner = await signupOwner({ name: example.owner, email: example.email, password, businessName: example.name });
    const businessId = owner.business.id;
    for (const item of example.offerings) {
      const [service, resource] = await Promise.all([
        ServiceModel.create({ businessId, name: item.name, durationMinutes: item.duration, price: item.price, isActive: true }),
        ResourceModel.create({ businessId, name: item.provider, type: 'room', capacity: item.capacity, status: 'active' }),
      ]);
      const weeklyWindows = [1,2,3,4,5].flatMap(dayOfWeek => [
        { dayOfWeek, startTime: '09:00', endTime: '11:00' },
        { dayOfWeek, startTime: '14:00', endTime: '16:00' },
      ]);
      await ProviderAvailabilityModel.create({ businessId, providerId: String(resource._id), providerType: 'resource', serviceId: String(service._id), weeklyWindows });
    }
    const generation = await generateWeeklySlots(businessId);
    const slot = await SlotModel.findOne({ businessId, status: 'available', datetime: { $gt: new Date(Date.now() + 3600000) } }).sort({ datetime:1 }).lean();
    if (slot) {
      await createWalkInBooking({
        businessId, providerId: slot.providerId, providerType: slot.providerType, serviceId: slot.serviceId,
        datetime: slot.datetime, createdBy: owner.user.id,
        customer: { name: 'Demo Guest', contactType: 'phone', contact: '0000000000' },
      });
    }
    console.log(example.name, '/b/'+owner.business.slug, generation.created+' slots', 'local owner '+example.email);
  }
  console.log('Demo owners use this local-only password:', password);
} finally {
  await jobsQueue.close();
  queueConnection.disconnect();
  redis.disconnect();
  await mongoose.disconnect();
}

