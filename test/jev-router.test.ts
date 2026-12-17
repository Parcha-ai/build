/**
 * Jev as the Auto Routing classifier: the typed request it gets and how its
 * answers become a route. No network.
 *
 *   node -r ts-node/register/transpile-only test/jev-router.test.ts
 */
import assert from 'node:assert/strict';
import { buildJevRouteRequest, parseJevRouteResponse, JEV_DEFAULT_MODEL } from '../src/main/services/jev-router.service';

const config = { buildModel: 'codex:gpt-6.3-astra', planModel: 'claude-opus-5-5', refineModel: 'cursor:composer-2.5', fallbackModel: 'claude-sonnet-5-5' };
const categories = [{ id: 'custom-sec', label: 'Security', description: 'Auth and secrets', tier: 'verify' as const, model: 'claude-fable-5-2', keywords: ['auth', 'oauth'] }];
let checks = 0;
const check = (fn: () => void) => { fn(); checks += 1; };

const body = buildJevRouteRequest({ message: 'Fix the 403 on login', config, customCategories: categories, recentContext: 'user: earlier' }) as any;
check(() => assert.equal(body.model, JEV_DEFAULT_MODEL));
check(() => assert.equal(body.state.request, 'Fix the 403 on login'));
check(() => assert.equal(body.questions.use_case.type, 'choice'));
check(() => assert.deepEqual(Object.keys(body.questions.use_case.criteria), ['plan', 'build', 'verify', 'refine', 'pr', 'fallback', 'custom-sec']));
check(() => assert.match(body.questions.use_case.criteria['custom-sec'], /Security: Auth and secrets \(keywords: auth, oauth\)/));
check(() => assert.deepEqual(Object.keys(body.questions.plan_first.criteria), ['start', 'suggest', 'none']));

// A use case answer → that row's model; plan_first carried through.
const build = parseJevRouteResponse({ answers: { use_case: { choice: 'build', confidence: 0.91 }, plan_first: { choice: 'none', confidence: 0.8 } } }, config, categories);
check(() => assert.equal(build?.leadTier, 'build'));
check(() => assert.equal(build?.leadModel, 'codex:gpt-6.3-astra'));
check(() => assert.equal(build?.confidence, 0.91));
check(() => assert.equal(build?.planningGateAction, 'none'));
check(() => assert.deepEqual(build?.stages, []));
// Confidence from probabilities when no confidence field.
check(() => assert.equal(parseJevRouteResponse({ answers: { use_case: { choice: 'plan', probabilities: { plan: 0.7, build: 0.3 } } } }, config, categories)?.confidence, 0.7));
// A custom category → its model and tier, matchedCategoryId set.
const sec = parseJevRouteResponse({ answers: { use_case: { choice: 'custom-sec', confidence: 0.8 } } }, config, categories);
check(() => assert.deepEqual([sec?.leadTier, sec?.leadModel, sec?.matchedCategoryId], ['verify', 'claude-fable-5-2', 'custom-sec']));
// fallback maps to a tier the router knows, with the fallback row's model.
const fallback = parseJevRouteResponse({ answers: { use_case: { choice: 'fallback', confidence: 0.6 } } }, config, categories);
check(() => assert.deepEqual([fallback?.leadTier, fallback?.leadModel], ['refine', 'claude-sonnet-5-5']));
// Unknown choice or malformed body → null (router falls back).
check(() => assert.equal(parseJevRouteResponse({ answers: { use_case: { choice: 'deploy-to-mars', confidence: 0.99 } } }, config, categories), null));
check(() => assert.equal(parseJevRouteResponse({ error: 'bad key' }, config, categories), null));
check(() => assert.equal(parseJevRouteResponse(null, config, categories), null));

console.log(`jev-router: ${checks} checks passed`);
