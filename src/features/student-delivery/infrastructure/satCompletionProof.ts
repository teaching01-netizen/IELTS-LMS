import { peekClientSessionIdForStudentKey, satWriterStudentKey } from "@services/studentAttemptRepository";

// Pre-fix exits removed the locator. Match the original check-in secret to
// this browser's room writer without minting an identity or sending labels.
export function satCompletionProof(scheduleId: string): string | null {
  let proof: string | null = null;
  try {
    const prefix = "practice-entry:v1:";
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(prefix)) continue;
      const [scope, code, email] = JSON.parse(key.slice(prefix.length));
      const writer = peekClientSessionIdForStudentKey(scheduleId, code
        ? satWriterStudentKey(scheduleId, code)
        : `open-link-${scope}-${email}`);
      if (!writer) continue;
      const secret = localStorage.getItem(key);
      if (!secret || !/^[a-f0-9]{64}$/i.test(secret)) continue;
      if (proof) return null;
      proof = `${secret}.${writer}`;
    }
  } catch {
    return null;
  }
  return proof;
}
