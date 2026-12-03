export const trackedQueues = {
  yardSign: { name: 'Yard Sign', extension: '8003', publicNumber: '+18449228339',
    landingEnv: 'YARD_SIGN_LANDING', key: 'yard-sign', job: 'open-yard-sign-item' },
  truck: { name: 'Truck', extension: '8013', publicNumber: '+18668528339',
    landingEnv: 'TRUCK_LANDING', key: 'truck', job: 'open-truck-item' },
} as const;

export type TrackedRoute = keyof typeof trackedQueues;
export function isTrackedRoute(value: unknown): value is TrackedRoute {
  return typeof value === 'string' && Object.hasOwn(trackedQueues, value);
}
