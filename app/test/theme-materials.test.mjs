import test from 'node:test';
import assert from 'node:assert/strict';
import { materialCSS, wantsAcrylic, groupedTheme, groups, groupFor } from '../renderer/theme-materials.js';

test('native acrylic only backs exposed window surfaces without wallpaper', () => {
  const acrylic = { kind: 'acrylic' };
  for (const key of ['workspace', 'sidenav']) {
    const parts = { [key]: acrylic };
    assert.equal(wantsAcrylic({ parts }), true);
    assert.equal(wantsAcrylic({ parts, image: 'data:image/webp;base64,AAAA' }), false);
  }
  assert.equal(wantsAcrylic({ parts: { card: acrylic, composer: acrylic } }), false);
  assert.equal(wantsAcrylic({}), false);
  assert.match(materialCSS({ parts: { composer: acrylic } }), /acrylic-noise\.svg/);
});

test('uniform blur ignores stored angles and respects component bounds', () => {
  for (const preview of [true,false]) {
    for (const key of Object.keys(groups)) {
      const css = angle => materialCSS({image:'data:image/webp;base64,AAAA',parts:{[key]:{kind:'blur',angle,blur:22}}},preview);
      assert.equal(css(0),css(360));
      assert.doesNotMatch(css(135),/mask-image|::after/);
      assert.match(css(135),/filter:blur\(22px\)/);
    }
    const parts = {sidenav:{kind:'blur',blur:24}};
    for (const sidebarImage of ['hide','show']) {
      assert.doesNotMatch(materialCSS({parts,image:'data:image/webp;base64,AAAA',sidebarImage},preview),/filter:blur/);
    }
    assert.match(materialCSS({parts:{card:{kind:'gradient',angle:75}}},preview),/linear-gradient\(75deg/);
  }
});

test('scopes real and sample surfaces independently', () => {
  const config = { parts: { card: { kind: 'solid', color: '#123456' } } };
  assert.match(materialCSS(config), /:root\[data-background="custom"\] \.msg-row\.user \.bubble/);
  assert.match(materialCSS(config, true), /#theme-sample \[data-sample="user"\]/);
  assert.doesNotMatch(materialCSS(config, true), /\.msg-row/);
});
test('rejects injected values and clamps numeric controls', () => {
  const css = materialCSS({ image: 'data:image/webp;base64,AAAA', zoom: 999, x: -5, parts: { card: { kind: 'glass', color: '#fff;}body{display:none', text: 'red', blur: 999, radius: -4 } } });
  assert.doesNotMatch(css, /display:none|color:red|#fff;/);
  assert.match(css, /scale\(2\.5\)/);
  assert.match(css, /blur\(50px\)/);
  assert.match(css, /border-radius:0px/);
  assert.doesNotMatch(materialCSS({ parts: { bogus: { kind: 'solid' }, card: { kind: 'evil' } } }), /background/);
});
test('does not interpolate image data and preserves missing parts', () => {
  assert.equal(materialCSS({}), '');
  assert.equal(materialCSS({ image: 'data:image/svg+xml;base64,AAAA' }), '');
  const css = materialCSS({ image: 'data:image/webp;base64,AAAA' }, true);
  assert.match(css, /#theme-sample-wallpaper/);
  assert.doesNotMatch(css, /AAAA|#app/);
});
test('six preview groups paint only their own bounded surfaces', () => {
  const expected = {workspace:['workspace','toolbar','workbench'], sidenav:['sidenav','titlebar'],
    card:['card','popup','settings','button','user','composer'], assistant:['assistant'],send:['send'],code:['code']};
  assert.equal(Object.keys(groups).length,6);
  for (const [group, keys] of Object.entries(expected)) {
    const config = {image:'data:image/webp;base64,AAAA',parts:{[group]:{kind:'glass', blur:12}}};
    for (const preview of [false,true]) {
      const css = materialCSS(config,preview);
      assert.equal(css.match(/filter:blur\(12px\)/g)?.length,group === "sidenav" ? 1 : keys.length,group);
      assert.doesNotMatch(css, /#app::before|#theme-sample::before/);
      for (const key of keys) {
        assert.equal(groupFor(key),group);
        if (preview) assert.ok(css.includes('[data-sample="' + key + '"]'));
      }
    }
  }
});

test('custom cards can shape primary actions without repainting their paired colors', () => {
  for (const kind of ['solid', 'gradient', 'acrylic', 'blur', 'glass']) {
    const css = materialCSS({ parts: { card: { kind, color: '#242630', text: '#ffffff', radius: 17 } } });
    const rules = css.split('}').filter(rule => rule.includes('.ui-btn-primary'));
    assert.equal(rules.length, 1, kind);
    assert.match(rules[0], /\.ui-btn-primary\{border-radius:17px$/, kind);
  }
});

test('split themes merge once with preview precedence and no reset resurrection', () => {
  const old = {independentParts:true,titlebarImage:'show',parts:{toolbar:{kind:'glass'},sidenav:{kind:'blur'},
    titlebar:{kind:'solid'},popup:{kind:'gradient'},user:{kind:'acrylic'}}};
  const theme = groupedTheme(old);
  assert.deepEqual(theme.parts,{workspace:{kind:'glass'},sidenav:{kind:'blur'},card:{kind:'gradient'}});
  assert.equal(theme.sidebarImage,'show');
  assert.equal(old.parts.titlebar.kind,'solid');
  delete theme.parts.card;
  assert.deepEqual(groupedTheme(theme),theme);
});

test('composer menus share card settings without creating an ancestor backdrop root', () => {
  const composer = {kind:'blur',blur:4}, card = {kind:'glass',blur:32};
  const old = {parts:{composer,card}};
  assert.deepEqual(groupedTheme(old).parts,{card});
  assert.deepEqual(groupedTheme({parts:{composer}}).parts,{card:composer});
  assert.equal(old.parts.composer,composer);
  const css = materialCSS(groupedTheme(old));
  assert.match(css,/bot-composer-box\)::before\{[^}]+backdrop-filter:blur\(32px\)/);
  assert.doesNotMatch(css,/bot-composer-box\)\{[^}]+backdrop-filter|blur\(4px\)/);
});
