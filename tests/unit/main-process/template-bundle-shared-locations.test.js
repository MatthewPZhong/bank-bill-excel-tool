'use strict';

// v3.2.31 模板包导入时「不同地区共用该模板」的逐条核对：结果不受包内条目顺序影响，不静默丢掉本机已勾选的地区
const assert = require('node:assert/strict');
const test = require('node:test');
const { createBundleSharedLocationPlan } = require('../../../src/main-process/template-bundle-shared-locations');
const { splitName } = require('../../../src/backend/database/statement-shared-location-repository');

const owner = (ownerType, id, name, sharedLocations = []) => ({ ownerType, id, name, ...splitName(name), sharedLocations });

test('本包先导入的归属参与后面条目的冲突核对，先后顺序不影响结论', () => {
  const shared = { name: 'ZXC-US', channelName: '', sharedLocations: ['EU'] };
  const separate = { name: 'ZXC-EU', channelName: '' };
  for (const [first, second] of [[shared, separate], [separate, shared]]) {
    const plan = createBundleSharedLocationPlan({ templates: [first, second] });
    assert.deepEqual(plan.check(first), []);
    plan.commit(first, 1);
    assert.equal(plan.check(second).length, 1, `${first.name} 先导入`);
  }
});

test('本机共用了其他地区的普通模板被包归入没有共用地区的渠道：不导入；包里写明了渠道的共用地区时以包为准', () => {
  const locals = new Map([['ZXC-US-2', { id: 5, channelName: '' }], ['ZXC-US', { id: 4, channelName: '' }]]);
  const templates = [{ name: 'ZXC-US', channelName: 'ZXC-US' }, { name: 'ZXC-US-2', channelName: 'ZXC-US' }];
  const plan = (channels) => createBundleSharedLocationPlan({
    owners: [owner('template', 4, 'ZXC-US'), owner('template', 5, 'ZXC-US-2', ['EU'])], templates, channels,
    findTemplate: (entry) => locals.get(entry.name) || null
  });
  const older = plan([{ name: 'ZXC-US' }]);
  assert.deepEqual(older.check(templates[0]), []);
  older.commit(templates[0], 4);
  assert.match(older.check(templates[1]).join(''), /「ZXC-US-2」共用了 EU/);
  assert.deepEqual(plan([{ name: 'ZXC-US', sharedLocations: ['EU'] }]).check(templates[1]), []);
});

test('同一渠道里还没有导入的模板仍占着自己原来的地区，导入后才取代', () => {
  const ids = { 'ZXC-US': 4, 'ZXC-GB': 5 };
  const [us, gb, eu] = [{ name: 'ZXC-US', channelName: 'ZXC-US' }, { name: 'ZXC-GB', channelName: 'ZXC-US' }, { name: 'ZXC-EU', channelName: '' }];
  const plan = createBundleSharedLocationPlan({
    owners: [owner('template', 4, 'ZXC-US'), owner('template', 5, 'ZXC-GB', ['EU'])], templates: [us, gb, eu],
    channels: [{ name: 'ZXC-US', sharedLocations: [] }], findTemplate: (entry) => (ids[entry.name] ? { id: ids[entry.name], channelName: '' } : null)
  });
  plan.commit(us, 4);
  assert.match(plan.check(eu).join(''), /已由模板「ZXC-GB」共用/);
  assert.deepEqual(plan.check(gb), []);
  plan.commit(gb, 5);
  assert.deepEqual(plan.check(eu), []);
});

test('同一渠道里别的模板还没有轮到、或已被跳过时，不能当作它让出了地区', () => {
  const build = () => {
    const [gb, eu] = [{ name: 'ZXC-GB', channelName: 'ZXC-EU' }, { name: 'ZXC-EU', channelName: 'ZXC-EU' }];
    return { gb, eu, plan: createBundleSharedLocationPlan({
      owners: [owner('template', 5, 'ZXC-GB', ['EU'])], templates: [gb, eu], channels: [{ name: 'ZXC-EU', sharedLocations: [] }],
      findTemplate: (entry) => (entry === gb ? { id: 5, channelName: '' } : null)
    }) };
  };
  const skippedFirst = build();
  skippedFirst.plan.skip(skippedFirst.gb);
  assert.match(skippedFirst.plan.check(skippedFirst.eu).join(''), /已由模板「ZXC-GB」共用/);
  const pending = build();
  assert.match(pending.plan.check(pending.eu, { assumesPending: false }).join(''), /已由模板「ZXC-GB」共用/);
  assert.deepEqual([pending.plan.check(pending.eu), pending.plan.check(pending.gb, { assumesPending: false })], [[], []]);
  pending.plan.commit(pending.gb, 5);
  assert.deepEqual(pending.plan.check(pending.eu, { assumesPending: false }), []);
});

test('本机子模板所属渠道共用了其他地区，旧包把它归入另一个渠道：不导入；新渠道写明共用地区时以包为准', () => {
  const templates = [{ name: 'child', channelName: 'ZXC-GB' }];
  const plan = (channels) => createBundleSharedLocationPlan({
    owners: [owner('channel', 3, 'ZXC-US', ['EU'])], templates, channels, findTemplate: () => ({ id: 9, name: 'child', channelName: 'ZXC-US' })
  });
  assert.match(plan([{ name: 'ZXC-GB' }]).check(templates[0]).join(''), /渠道「ZXC-US」共用了 EU/);
  assert.deepEqual(plan([{ name: 'ZXC-GB', sharedLocations: [] }]).check(templates[0]), []);
});
