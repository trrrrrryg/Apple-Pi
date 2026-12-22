import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

export async function verifyUsage({profile, send, evaluate, until, screenshot}) {
  const dir = path.join(profile, "sessions");
  await fs.mkdir(dir, {recursive:true});
  const fixture = path.join(dir, "usage-test.jsonl");
  const rows = Array.from({length:380}, (_,i) => {
    const stamp = new Date();
    stamp.setDate(stamp.getDate()-i);
    if (i > 1 && (i % 7 === 3 || i % 5 === 0 || (i > 90 && i < 115))) return "";
    return JSON.stringify({type:"message",id:String(i),timestamp:stamp.toISOString(),message:{role:"assistant",usage:{totalTokens:1000+i%17*2300,cost:{total:.003}}}});
  });
  await fs.writeFile(fixture,rows.join("\n"));
  await send("Emulation.setDeviceMetricsOverride",{width:1120,height:900,deviceScaleFactor:1,mobile:false});
  await evaluate("document.querySelector('#btn-open-settings').click(); document.querySelector('[data-tab=usage]').click();true");
  await until(()=>evaluate("!!document.querySelector('.ta-summary b')"));
  assert.equal(await evaluate("document.querySelector('.ta-summary b').textContent"),"1,000");
  assert.equal(await evaluate("document.querySelectorAll('.ta-period button')[1].click();document.querySelector('.ta-summary b').textContent"),"3,300");
  await evaluate("document.querySelector('.ta-period button:last-child').click();true");
  for(const theme of ["dark","light"]) {
    await evaluate("document.documentElement.dataset.theme='"+theme+"'; true");
    await new Promise(resolve=>setTimeout(resolve,480));
    const point = await evaluate("(()=>{const r=document.querySelector('.ta-grid button:last-child').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
    await send("Input.dispatchMouseEvent",{type:"mouseMoved", ...point});
    await until(()=>evaluate("document.querySelector('.ta-tip:not([hidden])')?.textContent.includes('1,000 Tokens')"));
    await new Promise(resolve=>setTimeout(resolve,260));
    assert.ok(await evaluate("document.querySelector('.ta-tip').getBoundingClientRect().width > 0"));
    await screenshot("usage-"+theme);
  }
  await evaluate("document.querySelector('.ta-line button:last-child').focus();true");
  assert.ok(await evaluate("document.querySelector('.ta-tip:not([hidden])').textContent.includes('–')"));
  await send("Emulation.setDeviceMetricsOverride",{width:570,height:600,deviceScaleFactor:1,mobile:false});
  await evaluate("const yearPicker=document.querySelector('.ta-tools select');yearPicker.selectedIndex=1;yearPicker.dispatchEvent(new Event('change'));true");
  assert.ok(await evaluate("document.querySelectorAll('.ta-grid button').length>=365"));
  assert.ok(await evaluate("document.querySelector('[data-pane=usage]').scrollWidth<=document.querySelector('[data-pane=usage]').clientWidth"));
  assert.ok(await evaluate("document.querySelector('.ta-scroll').scrollWidth<=document.querySelector('.ta-scroll').clientWidth"));
  await screenshot("usage-narrow");
  await evaluate("document.querySelector('#btn-close-settings').click();true");
  await send("Emulation.clearDeviceMetricsOverride");
  await fs.unlink(fixture);
}
