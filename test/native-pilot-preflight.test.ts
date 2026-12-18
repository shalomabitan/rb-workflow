import { expect, it } from 'vitest';
const { checkManifest } = require('../pilot/native-routing/check-manifest.cjs');
const baseline = { protectedNumbers: ['+12125550100'], protectedExtensions: ['8010'],
  production: { slackChannelId: 'CPROD', mondayBoardId: '18393063747' } };
const manifest = { productionActivationAllowed: false, productionRoutingChangesAllowed: false,
  awsAccount: '488762301321', region: 'us-west-2', zoomInventoryExportSha256: 'a'.repeat(64),
  testNumber: '+12125550101', testNumberWasUnassigned: true, testQueueExtension: '18010', testQueueWasUnassigned: true,
  dedicatedTestEndpointVerified: true, productionMembersOrOverflowTargetsUsed: false,
  testSlackChannelId: 'GTEST', testSlackChannelPrivateVerified: true, testMondayBoardId: '999999',
  testMondayBoardPrivateVerified: true, testMondayAutomationsDisabledVerified: true,
  isolatedPersistenceVerified: true, productionCredentialsOrSecretsMounted: false,
  testCallerAllowlist: ['+12125550102', '+12125550103'], maximumFirstAlertLatencyMs: 5000,
  minimumExternalCalls: 10, minimumInternalCalls: 6, observeAfterFinalCallMs: 900000 };
it('permits only a complete isolated setup review, without authorizing a live test or production change', () => {
  expect(checkManifest(manifest, baseline)).toEqual([]);
});
it.each([
  { testNumber: '+12125550100' }, { testQueueExtension: '8010' }, { testMondayBoardId: '18393063747' },
  { testSlackChannelId: 'CPROD' }, { awsAccount: '928621976240' },
  { productionMembersOrOverflowTargetsUsed: true }, { productionCredentialsOrSecretsMounted: true },
  { productionActivationAllowed: true }, { productionRoutingChangesAllowed: true },
  { zoomInventoryExportSha256: null }, { isolatedPersistenceVerified: false },
  { testQueueWasUnassigned: false }, { testCallerAllowlist: ['+12125550102', '+12125550102'] },
])('blocks live routing, live destinations, credentials and unverified resources: %j', change => {
  expect(checkManifest({ ...manifest, ...change }, baseline).length).toBeGreaterThan(0);
});
