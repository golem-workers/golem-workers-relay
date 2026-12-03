// Inputs come from the authorized assignment operation and the scheduler, not
// from credential equality. Never infer refresh provenance from profile ID.
type Job = Readonly<{
  id: string; profile: string; enabled: boolean; model: string;
  revision: string; autoDisabledReason?: string;
}>;
export function replacementCronEdits(
  source: string, destination: string, before: readonly Job[], current: readonly Job[],
) {
  if (!source || !destination) throw new Error("Missing authorized account");
  const indexed = new Map(current.map(job => [job.id, job]));
  if (indexed.size !== current.length || new Set(before.map(job => job.id)).size !== before.length)
    throw new Error("Ambiguous automation inventory");
  return before.filter(job => job.profile === source && job.enabled).map(old => {
    const now = indexed.get(old.id);
    // Revision is the scheduler's conditional-write token. An intervening
    // operator edit or disable must win; don't infer intent from a checkbox.
    if (!now || now.revision !== old.revision || now.profile !== source ||
        !now.enabled || now.model !== old.model || !old.model || !now.revision)
      throw new Error("Automation changed during subscription transition");
    return { id: old.id, expectedRevision: now.revision, model: now.model, profile: destination };
  });
}
