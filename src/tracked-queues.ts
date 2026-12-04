export const trackedQueues = {
  yardSign: { name: 'Yard Sign', extension: '8003', publicNumbers: ['+18449228339'],
    landingEnv: 'YARD_SIGN_LANDING', key: 'yard-sign', job: 'open-yard-sign-item' },
  truck: { name: 'Truck', extension: '8013', publicNumbers: ['+18668528339'],
    landingEnv: 'TRUCK_LANDING', key: 'truck', job: 'open-truck-item' },
  radius: { name: 'Radius', extension: '8010', publicNumbers: ['+19093590134', '+18442028339'],
    landingEnv: 'RADIUS_LANDING', key: 'radius', job: 'open-radius-item' },
} as const;

export type TrackedRoute = keyof typeof trackedQueues;
export const mainItemRoutes = {
  queue111: { name: 'Main', key: 'queue111', landingEnv: 'FIRST_NUMBER_LANDING', job: 'open-queue111-item' },
  receptionist: { name: 'Main Auto Receptionist', key: 'receptionist', landingEnv: 'MENU_LANDING', job: 'open-receptionist-item' },
} as const;
export const itemRoutes = { ...trackedQueues, ...mainItemRoutes };
export type ItemRoute = keyof typeof itemRoutes;
export type MainItemRoute = keyof typeof mainItemRoutes;
export function isMainItemRoute(route: unknown): route is MainItemRoute {
  return typeof route === 'string' && Object.hasOwn(mainItemRoutes, route);
}
export function isTrackedRoute(value: unknown): value is TrackedRoute {
  return typeof value === 'string' && Object.hasOwn(trackedQueues, value);
}

export function hasPublicNumber(queue: typeof trackedQueues[TrackedRoute], number: string | undefined): boolean {
  return queue.publicNumbers.some(publicNumber => publicNumber === number);
}

export function configuredTrackedLandings(): string[] {
  return Object.values(trackedQueues).map(queue => process.env[queue.landingEnv]).filter((n): n is string => !!n);
}
