// Campaign attribution uses the public number on the postcard. An internal
// queue transfer and the private forwarding numbers do not identify a campaign.
const postcardNumbers = new Set([
  '+18553028339', '+19097577507', '+18589999198', '+17147708136',
  '+18779201984', '+14085161306', '+18054160805',
]);

export function isPostcardNumber(number?: string | null): boolean {
  if (!number || !/^\+?[\d ().-]+$/.test(number)) return false;
  const digits = number.replace(/\D/g, '');
  const canonical = digits.length === 10 ? '+1' + digits : '+' + digits;
  return postcardNumbers.has(canonical);
}

export function queueWithoutPostcardAttribution(name: string): string {
  return name.trim() === '111' ? 'Main' : name;
}
