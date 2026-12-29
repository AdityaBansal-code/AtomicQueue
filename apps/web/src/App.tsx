import { lazy, Suspense } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'

import { useAuth } from '@/lib/use-auth'
import { LandingPage } from '@/features/marketing/LandingPage'
import { BusinessDirectoryPage } from '@/features/marketing/BusinessDirectoryPage'
import { LoginPage } from '@/features/auth/LoginPage'
import { SignupPage } from '@/features/auth/SignupPage'
import { AcceptInvitePage } from '@/features/auth/AcceptInvitePage'
import { RequireAuth } from '@/features/auth/RequireAuth'
import { DashboardLayout } from '@/features/tenants/DashboardLayout'
import { ServicesPage } from '@/features/tenants/ServicesPage'
import { StaffPage } from '@/features/tenants/StaffPage'
import { SchedulePage } from '@/features/bookings/SchedulePage'
import { WalkInBookingPage } from '@/features/bookings/WalkInBookingPage'
import { PublicBookingPage } from '@/features/bookings/PublicBookingPage'
import { MagicLinkManagePage } from '@/features/bookings/MagicLinkManagePage'
import { StaffBookingsPage } from '@/features/bookings/StaffBookingsPage'
import { StaffWaitlistPage } from '@/features/bookings/StaffWaitlistPage'

const DashboardOverviewPage = lazy(() => import('@/features/tenants/DashboardOverviewPage').then((m) => ({ default: m.DashboardOverviewPage })))

function App() {
  const { status } = useAuth()

  return (
    <Suspense fallback={<div className="grid min-h-screen place-items-center text-sm text-muted-foreground">Loading page...</div>}>
    <Routes>
      <Route path="/" element={<LandingPage />} />
      <Route path="/login" element={<LoginPage />} />
      <Route path="/signup" element={<SignupPage />} />
      <Route path="/accept" element={<AcceptInvitePage />} />
      <Route path="/businesses" element={<BusinessDirectoryPage />} />
      <Route path="/b/:slug" element={<PublicBookingPage />} />
      <Route path="/manage" element={<MagicLinkManagePage />} />

      <Route element={<RequireAuth />}>
        <Route path="/dashboard" element={<DashboardLayout />}>
          <Route index element={<DashboardOverviewPage />} />
          <Route path="services" element={<ServicesPage />} />
          <Route path="staff" element={<StaffPage />} />
          <Route path="schedule" element={<SchedulePage />} />
          <Route path="walk-in" element={<WalkInBookingPage />} />
          <Route path="bookings" element={<StaffBookingsPage />} />
          <Route path="waitlist" element={<StaffWaitlistPage />} />
        </Route>
      </Route>

      <Route
        path="*"
        element={
          <Navigate
            to={status === 'authenticated' ? '/dashboard' : '/'}
            replace
          />
        }
      />
    </Routes>
    </Suspense>
  )
}

export default App
