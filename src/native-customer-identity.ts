// Pure shared identity check. No environment, database or production bootstrap.
export function nativeCustomerIdentity(callerType: string | undefined, phone: string | undefined, companyNumbers: readonly string[]) {
  if (callerType !== 'pstn') return { kind: 'skip' as const, reason: 'not-external-caller' };
  if (!phone || !/^\+[1-9]\d{7,14}$/.test(phone)) return { kind: 'skip' as const, reason: 'no-callback-number' };
  if (companyNumbers.includes(phone)) return { kind: 'skip' as const, reason: 'company-caller-id' };
  return { kind: 'customer' as const, phone };
}
