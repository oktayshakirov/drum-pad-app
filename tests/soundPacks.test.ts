import assert from 'node:assert/strict';
import {test} from 'node:test';
import './setup';

// Loaded after the setup, because loading a pack loads all of its files.
const {soundPacks, metronome} = require('../src/assets/sounds') as typeof import('../src/assets/sounds');
const packs = Object.entries(soundPacks);

test('every pack has a cover, a demo and all of its sound files', () => {
  assert.ok(packs.length > 0);
  for (const [key, pack] of packs) {
    assert.ok(pack.cover, `${key} cover`);
    assert.ok(pack.demo, `${key} demo`);
    for (const [name, file] of Object.entries(pack.sounds)) {
      assert.match(String(file), /\.mp3$/, `${key} ${name}`);
    }
  }
  assert.ok(metronome.tick && metronome.beep && metronome.block);
});

test('a pack is stored under its own id, because unlocks are saved by id', () => {
  for (const [key, pack] of packs) assert.equal(pack.id, key);
});

test('pads come in full pages of twelve, numbered without gaps', () => {
  for (const [key, pack] of packs) {
    const ids = pack.padConfig.map(pad => pad.id).sort((x, y) => x - y);
    assert.equal(ids.length % 12, 0, key);
    assert.deepEqual(ids, ids.map((_, i) => i + 1), key);
  }
});

test('every pad plays a sound that its pack has', () => {
  for (const [key, pack] of packs) {
    for (const pad of pack.padConfig) {
      if (pad.sound === null) continue;
      assert.ok(pack.sounds[pad.sound], `${key} pad ${pad.id}: ${pad.sound}`);
    }
  }
});

test('a sound that cuts others off belongs to one group only', () => {
  for (const [key, pack] of packs) {
    const grouped = Object.values(pack.soundGroups ?? {}).flat();
    assert.equal(new Set(grouped).size, grouped.length, key);
    for (const sound of grouped) assert.ok(pack.sounds[sound], `${key}: ${sound}`);
  }
});

test('the tempo is a number the metronome can use', () => {
  for (const [key, pack] of packs) {
    const bpm = Number(pack.bpm);
    assert.ok(bpm >= 40 && bpm <= 240, `${key}: ${pack.bpm}`);
  }
});

test('pad colours are full hex colours', () => {
  for (const [key, pack] of packs) {
    for (const pad of pack.padConfig) {
      assert.match(pad.color ?? '', /^#[0-9a-f]{6}$/i, `${key} pad ${pad.id}`);
    }
  }
});
