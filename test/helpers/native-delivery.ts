import { nativeOwnerFingerprint, type NativeDeliveryStore, type NativeSnapshot } from '../../src/native-delivery';
export function memoryNativeDeliveryStore(): NativeDeliveryStore {
  const rows = new Map<string, NativeSnapshot>();
  return {
    async claim(owner) {
      if (rows.has(owner.callId)) return false;
      rows.set(owner.callId, { fingerprint: nativeOwnerFingerprint(owner) }); return true;
    },
    async read(id) { return rows.get(id); },
    async record(id, destination, receipt) {
      const row = rows.get(id); if (!row || row[destination]) throw Error('Invalid receipt transition');
      row[destination] = receipt;
    },
  };
}
export const testNativeCompanyNumbers = '+18553028339,+19093590134,+18442028339,+18449228339,+18668528339';
