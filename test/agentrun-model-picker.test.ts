// node --test -r ts-node/register/transpile-only test/agentrun-model-picker.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentRunModelChoice, AgentRunModelOptions } from '../src/shared/types';
import {
  agentRunChoiceBlock, agentRunSelection, AgentRunModelButton, AgentRunModelNotice, AgentRunModelPicker, RetryEarlierSend,
} from '../src/renderer/components/chat/AgentRunModelPicker';
import { AgentRunBilling } from '../src/renderer/components/projects/AgentRunBilling';
import * as ui from '../src/renderer/components/projects/workspace-ui';

const options: AgentRunModelOptions = {
  direct: true, effortOnly: true, revision: 'revision-a', completed: true, completedTurn: '1.00001',
  currentModel: 'provider/small', currentPayer: 'Example plan', currentEffort: 'low',
  models: [
    { id: 'provider/small', efforts: ['low', 'medium'], payer: 'Example plan' },
    { id: 'provider/large', efforts: ['high'], payer: 'Example plan' },
    { id: 'provider/other', efforts: [], payer: 'Other account' },
    { id: 'provider/unknown', efforts: [] },
    { id: 'provider/blocked', efforts: [], reason: 'This chat must stay on its plan.' },
  ],
};
const button = (modelOptions?: AgentRunModelOptions) => renderToStaticMarkup(createElement(AgentRunModelButton, {
  options: modelOptions, label: 'provider/small', onOpen: assert.fail,
}));

test('only direct selection gets a model button, with the existing fallback on older servers', () => {
  assert.match(button(options), /<button.*aria-haspopup="dialog".*provider\/small/);
  assert.match(button(), /Start a new AgentRun chat to change model/);
  assert.doesNotMatch(button({ ...options, direct: false }), /<button/);
  assert.match(button({ ...options, direct: false, directReason: 'External agent' }), /External agent/);
  const reason = 'This harness cannot change models.';
  assert.doesNotMatch(button({ ...options, reason }), /<button/);
  assert.match(renderToStaticMarkup(createElement(AgentRunModelNotice, { reason, onClear: assert.fail })), /cannot change models/);
  assert.equal(agentRunSelection({ ...options, reason }, 'provider/large', '', true).choice, undefined);
});

test('the interrupted-send action is separate from composer submission', () => {
  const html = renderToStaticMarkup(createElement(RetryEarlierSend, { sessionId: 'example' }));
  assert.match(html, /<button type="button".*>Retry earlier send<\/button>/);
});

test('selection keeps the exact turn and revision, limits effort per model, and blocks refused routes', () => {
  const selected = agentRunSelection(options, 'provider/large', 'high', false);
  assert.deepEqual(selected.choice, {
    model: 'provider/large', effort: 'high', payer: 'Example plan', revision: 'revision-a', completedTurn: '1.00001', confirmed: false,
  });
  assert.equal(agentRunSelection(options, 'provider/large', '', false).choice?.effort, undefined);
  assert.equal(agentRunSelection(options, 'provider/large', 'low', true).choice, undefined);
  assert.equal(agentRunSelection(options, 'provider/blocked', '', true).choice, undefined);
  assert.equal(agentRunSelection(options, 'provider/unlisted', '', true).choice, undefined);
  assert.equal(agentRunSelection({ ...options, direct: false }, 'provider/large', '', true).choice, undefined);
  assert.equal(agentRunSelection({ ...options, effortOnly: false }, 'provider/small', 'medium', true).choice, undefined);
  assert.equal(agentRunSelection(options, 'provider/small', 'low', true).choice, undefined);
  assert.equal(agentRunSelection({ ...options, direct: false }, 'provider/small', 'medium', false).choice?.effort, 'medium');
});

test('the real picker uses the New Chat billing control for changed or unknown payers, including effort-only changes', t => {
  t.mock.method(ui, 'DialogShell', ({ children, footer, subtitle }: Parameters<typeof ui.DialogShell>[0]) =>
    createElement(Fragment, null, subtitle, children, footer));
  const render = (data: AgentRunModelOptions, choice?: AgentRunModelChoice) => renderToStaticMarkup(createElement(AgentRunModelPicker, {
    options: data, choice, busy: false, onClose: assert.fail, onChoose: () => assert.fail(),
  }));
  const normal = render(options);
  assert.match(normal, /provider\/large/);
  assert.match(normal, /This chat must stay on its plan/);
  assert.doesNotMatch(normal, /checkbox/);
  for (const model of ['provider/unknown', 'provider/other']) {
    assert.equal(agentRunSelection(options, model, '', false).choice, undefined);
    const choice = agentRunSelection(options, model, '', true).choice;
    assert.ok(choice?.confirmed);
    const html = render(options, choice);
    assert.match(html, /checkbox/);
    assert.match(html, /disabled="">Use for next message/);
    if (model === 'provider/other') assert.match(html, /Other account/);
    else assert.match(html, /Unknown payer/);
  }
  const unknown = { ...options, direct: false, currentPayer: undefined,
    models: [{ ...options.models[0], payer: undefined }] };
  assert.equal(agentRunSelection(unknown, 'provider/small', 'medium', false).choice, undefined);
  assert.ok(agentRunSelection(unknown, 'provider/small', 'medium', true).choice?.confirmed);
  const effort = render(unknown);
  assert.match(effort, /medium/);
  assert.doesNotMatch(effort, /provider\/large|>high<|>Model</);
  assert.match(effort, /I accept possible charges/);
  const saved = renderToStaticMarkup(createElement(AgentRunBilling, { checked: false, saved: true }));
  assert.match(saved, /Confirmed for this server/);
  assert.doesNotMatch(saved, /checkbox/);
});

test('pending changes wait for completion, can be cleared to steer, and require confirmation again after a stale turn', () => {
  const busy = { ...options, completed: false, completedTurn: undefined };
  const pending = agentRunSelection(busy, 'provider/large', 'high', false).choice;
  assert.ok(pending);
  assert.equal(pending.completedTurn, undefined);
  assert.equal(agentRunSelection(options, 'provider/large', 'high', false, true).choice?.completedTurn, undefined);
  const reason = agentRunChoiceBlock(busy, pending, false);
  assert.match(reason ?? '', /turn finishes/);
  assert.match(agentRunChoiceBlock(options, pending, true) ?? '', /steer now/);
  assert.equal(agentRunChoiceBlock(busy, undefined, true), undefined);
  assert.equal(agentRunChoiceBlock(options, pending, false), undefined);
  const html = renderToStaticMarkup(createElement(AgentRunModelNotice, { choice: pending, reason, onClear: assert.fail }));
  assert.match(html, /Next message.*provider\/large.*high.*Clear.*turn finishes/);
  assert.match(agentRunChoiceBlock(options, { ...pending, completedTurn: '0.123' }, false) ?? '', /again/);
  assert.match(agentRunChoiceBlock(options, { ...pending, revision: 'older' }, false) ?? '', /again/);
  assert.match(agentRunChoiceBlock(options, { ...pending, payer: 'Different' }, false) ?? '', /again/);
  assert.match(agentRunChoiceBlock(undefined, pending, false) ?? '', /unavailable/);
});
