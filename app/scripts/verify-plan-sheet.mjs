import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
export async function verifyPlanSheet({send,evaluate,until,screenshot}) {
  if (process.env.APPLE_PI_TEST_REPLIES !== "1") throw Error("Plan sheet requires APPLE_PI_TEST_REPLIES=1");
  await until(() => evaluate("!!window._pi?.saveCurrentPlan"));
  await evaluate(`if(document.querySelector("#mini-review-panel").getAttribute("aria-hidden")==="false") document.querySelector("#btn-mini-review").click(); true`);
  assert.equal(await evaluate(`window._pi.saveCurrentPlan(["任务一","任务二","任务三"])`), true);
  await until(() => evaluate(`!document.querySelector("#plan-list-wrap").classList.contains("hidden")`));
  await delay(500);
  await evaluate(`if(document.querySelector("#mini-review-panel").getAttribute("aria-hidden")==="false") document.querySelector("#btn-mini-review").click(); true`);
  await until(() => evaluate(`!document.querySelector("#plan-list-wrap").inert`));
  const checkJoin = async () => {
    const joined = await evaluate(`(() => {
      const root = document.documentElement, card = document.querySelector(".plan-card");
      const enabled = root.hasAttribute("data-unified-radius");
      const radius = root.style.getPropertyValue("--global-radius");
      try {
        root.toggleAttribute("data-unified-radius", true);
        root.style.setProperty("--global-radius", "25px");
        const style = getComputedStyle(card);
        const gap = document.querySelector(".composer-box").getBoundingClientRect().top - card.getBoundingClientRect().bottom;
        return style.borderTopLeftRadius === "25px" && style.borderBottomLeftRadius === "0px"
          && style.borderBottomRightRadius === "0px" && Math.abs(gap) < 0.5;
      } finally {
        root.toggleAttribute("data-unified-radius", enabled);
        root.style.setProperty("--global-radius", radius);
      }
    })()`);
    assert.ok(joined, "unified radius must leave the plan sheet flush with the composer");
  };
  for (const width of [1340,680]) {
    await send("Emulation.setDeviceMetricsOverride",{width,height:880,deviceScaleFactor:1,mobile:false});
    await delay(500);
    await checkJoin();
    const sizes=await evaluate(`(() => {const card=document.querySelector("#plan-list-wrap .plan-card").getBoundingClientRect(), box=document.querySelector(".composer-box").getBoundingClientRect(); return {card:card.width,box:box.width}})()`);
    console.log("Plan widths",width,sizes);
    assert.ok(sizes.card < sizes.box && sizes.box-sizes.card < 100, "card slightly narrower than composer");
    await evaluate(`document.querySelector("#btn-plan-list").click(); true`);
    assert.equal(await evaluate(`document.querySelector("#btn-plan-list").getAttribute("aria-expanded")`),"true");
    await delay(500);
    await checkJoin();
    assert.ok(await evaluate(`document.querySelector(".plan-card").getBoundingClientRect().height > 80 && document.querySelector("#plan-list-items").getBoundingClientRect().bottom <= document.querySelector(".composer-box").getBoundingClientRect().top`));
    await screenshot(`plan-open-${width}`);
    await send("Input.dispatchKeyEvent",{type:"keyDown",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
    await send("Input.dispatchKeyEvent",{type:"keyUp",key:"Escape",code:"Escape",windowsVirtualKeyCode:27});
    assert.equal(await evaluate(`document.querySelector("#btn-plan-list").getAttribute("aria-expanded")`),"false");
    await delay(350);
    if (width === 680) {
      await evaluate(`document.querySelector("#btn-plan-list").click(); true`);
      await delay(450);
    }
    await evaluate(`document.querySelector("#btn-mini-review").click(); true`);
    await until(() => evaluate(`document.querySelector("#workspace").classList.contains("mr-plan-transferred")`));
    await delay(500);
    const state=await evaluate(`(() => {const card=document.querySelector("#plan-list-wrap .plan-card"),wrap=document.querySelector("#plan-list-wrap");return {pointer:getComputedStyle(card).pointerEvents,height:wrap.getBoundingClientRect().height,transform:getComputedStyle(card).transform}})()`);
    console.log("Plan transferred",width,state);
    assert.equal(state.pointer,"none"); assert.equal(state.height,0);
    await screenshot(`plan-transferred-${width}`);
    await evaluate(`document.querySelector("#btn-mini-review").click(); true`);
    await until(() => evaluate(`!document.querySelector("#workspace").classList.contains("mr-plan-transferred")`));
    await delay(500);
    assert.equal(await evaluate(`getComputedStyle(document.querySelector("#plan-list-wrap .plan-card")).pointerEvents`),"auto");
  }
  await send("Emulation.clearDeviceMetricsOverride");
  console.log("PASS: plan sheet interaction and review transfer");
}
