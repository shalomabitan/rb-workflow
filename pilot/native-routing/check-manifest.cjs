// Read-only safety preflight. This never provisions resources, places calls,
// changes routing, sends notifications, or activates the production feature.
const fs = require('node:fs');

function checkManifest(m, baseline) {
  const issues = [];
  const need = (condition, message) => { if (!condition) issues.push(message); };
  need(m.productionActivationAllowed === false && m.productionRoutingChangesAllowed === false, 'Production activation and routing changes must remain forbidden.');
  need(m.awsAccount === '488762301321' && m.region === 'us-west-2', 'Use the isolated staging AWS account in us-west-2.');
  need(/^[a-f0-9]{64}$/i.test(m.zoomInventoryExportSha256 || ''), 'Export and hash the current Zoom admin inventory first.');
  need(/^\+[1-9]\d{7,14}$/.test(m.testNumber || ''), 'Select a verified unpublished test DID.');
  need(!(baseline.protectedNumbers || []).includes(m.testNumber), 'The selected test DID is in the protected live routing baseline.');
  need(m.testNumberWasUnassigned === true, 'Verify the test DID was unassigned before selecting it.');
  need(/^\d{3,8}$/.test(m.testQueueExtension || '') && !(baseline.protectedExtensions || []).includes(m.testQueueExtension), 'Select a new test-only queue extension.');
  need(m.testQueueWasUnassigned === true, 'Verify the test extension was unused before selection.');
  need(m.dedicatedTestEndpointVerified === true && m.productionMembersOrOverflowTargetsUsed === false, 'Use a dedicated test endpoint and no live members/overflow destinations.');
  need(/^[CG][A-Z0-9]+$/.test(m.testSlackChannelId || '') && m.testSlackChannelId !== baseline.production.slackChannelId,
    'Select a separate test Slack channel.');
  need(m.testSlackChannelPrivateVerified === true, 'Verify the Slack test channel is private.');
  need(/^\d+$/.test(m.testMondayBoardId || '') && m.testMondayBoardId !== baseline.production.mondayBoardId,
    'Select a separate Monday test board.');
  need(m.testMondayBoardPrivateVerified === true && m.testMondayAutomationsDisabledVerified === true,
    'Verify the Monday test board is private and has no automations/integrations.');
  need(m.isolatedPersistenceVerified === true && m.productionCredentialsOrSecretsMounted === false,
    'Use isolated persistence and no production credentials/secrets.');
  need(Array.isArray(m.testCallerAllowlist) && new Set(m.testCallerAllowlist).size >= 2 &&
    m.testCallerAllowlist.every(n => /^\+[1-9]\d{7,14}$/.test(n) && !(baseline.protectedNumbers || []).includes(n)),
    'Confirm at least two authorized external test callers.');
  need(m.maximumFirstAlertLatencyMs > 0 && m.maximumFirstAlertLatencyMs <= 5000, 'Keep the initial first-alert threshold at five seconds or less.');
  need(m.minimumExternalCalls >= 10 && m.minimumInternalCalls >= 6 && m.observeAfterFinalCallMs >= 900000,
    'Retain the external/internal call counts and 15-minute post-test observation.');
  return issues;
}
module.exports = { checkManifest };
if (require.main === module) {
  try {
    const [manifestFile, baselineFile] = process.argv.slice(2);
    if (!manifestFile || !baselineFile) throw Error('Usage: node check-manifest.cjs MANIFEST.json BASELINE.json');
    const issues = checkManifest(JSON.parse(fs.readFileSync(manifestFile)), JSON.parse(fs.readFileSync(baselineFile)));
    console.log(JSON.stringify({ readyForIsolatedSetupReview: issues.length === 0, liveTestExecuted: false, issues }, null, 2));
    process.exitCode = issues.length ? 1 : 0;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
