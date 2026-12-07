import type { Metadata } from 'next'
import AdminShell from '@/components/admin/AdminShell'

// Server layout so the admin area can carry its own metadata; the interactive
// shell (sign-in check, sidebar) is the client component.
export const metadata: Metadata = {
  title: 'Admin',
  robots: { index: false, follow: false },
}

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  return <AdminShell>{children}</AdminShell>
}
