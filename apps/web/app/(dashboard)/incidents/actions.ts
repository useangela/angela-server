"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getUser, getActiveWorkspace, getMyRole, canDispose } from "@/lib/workspace";
import { serviceClient } from "@/lib/supabase/service";
import type { IncidentDisposition } from "@/lib/db";

const ALLOWED: IncidentDisposition[] = [
  "unreviewed",
  "true_positive",
  "false_positive",
  "duplicate",
  "wont_fix",
];

// Record an analyst disposition — the supervised label used to measure and
// improve reconciliation quality. Only the disposition fields are touched;
// severity/status/evidence are never modified here.
export async function setDisposition(formData: FormData) {
  const user = await getUser();
  if (!user) redirect("/login");
  const ws = await getActiveWorkspace();
  if (!ws) redirect("/onboarding");

  // Viewers are read-only — a disposition is a write, and it's the label the
  // reconciliation engine will learn from.
  if (!canDispose(await getMyRole(ws.id))) return;

  const id = String(formData.get("id") ?? "");
  const disposition = String(formData.get("disposition") ?? "") as IncidentDisposition;
  if (!id || !ALLOWED.includes(disposition)) return;

  const svc = serviceClient();
  await svc
    .from("incidents")
    .update({
      disposition,
      disposed_by: user.id,
      disposed_at: new Date().toISOString(),
    })
    .eq("id", id)
    .eq("workspace_id", ws.id);

  revalidatePath("/incidents");
}
