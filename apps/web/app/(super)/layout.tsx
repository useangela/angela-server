import { requireStaff } from "@/lib/admin";
import AdminSidebar from "./_components/AdminSidebar";

export const dynamic = "force-dynamic";

// Gate the whole group. Each page ALSO calls requireStaff() (a layout doesn't
// protect nested server components), but gating here keeps the shell itself
// staff-only too.
export default async function SuperLayout({ children }: { children: React.ReactNode }) {
  const { email } = await requireStaff();
  return (
    <div className="shell">
      <AdminSidebar email={email} />
      <div className="content">{children}</div>
    </div>
  );
}
