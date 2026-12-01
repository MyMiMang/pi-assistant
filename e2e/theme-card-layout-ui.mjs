// 真DOM主题卡片回归：单默认主题（纯白/纯黑）+ 长无空格自定义主题名，检查每张卡内文字与换行不溢出。
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { makeTempRun, startTempServer, browserEnv, cleanupTempRun } from './fixtures/temp-server.mjs';
import { stableShot } from './fixtures/stable-shot.mjs';
const root=fileURLToPath(new URL('..',import.meta.url));
const run=makeTempRun('pia-theme-layout-');
const port=await new Promise(resolve=>{const s=createServer().listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});
const base=`http://127.0.0.1:${port}`;
const srv=startTempServer({root,port,run});
const out=process.env.SHOT_DIR??join(run.runDir,'shots');mkdirSync(out,{recursive:true});
let browser;
try {
 const until=Date.now()+20000;
 while(true){try{if((await fetch(base+'/api/system')).ok)break;}catch{}if(Date.now()>until)throw Error('startup timeout');await new Promise(r=>setTimeout(r,100));}
 await fetch(base+'/api/settings',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({onboarded:true})});
 browser=await chromium.launch({executablePath:process.env.CHROME??'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,env:browserEnv(run)});
 const page=await browser.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(base+'/?settings=appearance');
 await page.locator('[data-theme-id="default"]').waitFor();
 assert.equal(await page.locator('button[data-theme-id]').first().getAttribute('data-theme-id'),'default');
 assert.equal(await page.locator('button[data-theme-id="default"]').getAttribute('aria-checked'),'true','fresh storage defaults to default');
 // 用「基于默认新建主题」进入主题工作台，设超长无空格名称并保存
 await page.getByTestId('copy-default').click();
 await page.getByTestId('theme-designer').waitFor();
 const name='LongDIYThemeNameNoSpaces';
 await page.getByTestId('theme-studio-name').fill(name);
 await page.getByTestId('theme-apply').click();
 await page.getByTestId('theme-designer').waitFor({state:'detached'});
 let checks=0;
 for(const width of [1280,760,390])for(const mode of ['light','dark']){
  await page.setViewportSize({width,height:1000});
  await page.evaluate(({mode})=>{localStorage.setItem('pia.skin','default');localStorage.setItem('pia.theme',mode);},{mode});
  await page.reload();await page.locator('[data-theme-id="default"]').waitFor();
  await page.waitForFunction(()=>[...document.querySelectorAll('[data-theme-id]')].some(x=>x.getAttribute('data-theme-id').startsWith('custom-')));
  await page.evaluate(()=>document.fonts.ready);
  const failures=await page.locator('[role="radiogroup"][aria-label="主题"]').evaluate(group=>{
   const failures=[];
   for(const card of group.querySelectorAll('button[data-theme-id]')){
    const b=card.getBoundingClientRect();
    for(const child of [...card.children].filter(x=>!x.classList.contains('pa-preview'))){
     const box=child.getBoundingClientRect();
     if(child.scrollWidth>child.clientWidth+1||box.right>b.right+1||box.bottom>b.bottom+1)failures.push(`${card.dataset.themeId}: text box overflow`);
     const walker=document.createTreeWalker(child,NodeFilter.SHOW_TEXT);
     while(walker.nextNode()){
      const range=document.createRange();range.selectNodeContents(walker.currentNode);
      for(const rect of range.getClientRects())if(rect.left<b.left-1||rect.right>b.right+1||rect.bottom>b.bottom+1)failures.push(`${card.dataset.themeId}: painted text outside card`);
     }
    }
   }
   return failures;
  });
  assert.deepEqual(failures,[],`${width}/${mode}`);checks++;
  if(mode==='dark'&&width!==760)await stableShot(page,page.getByTestId('settings-dialog'),join(out,`theme-cards-${width}.png`));
 }
 assert.deepEqual(errors,[]);console.log(`PASS ${checks} viewport/mode combinations; default + long DIY theme name stay inside each card`);
}finally{await browser?.close();await srv.stop();cleanupTempRun(run);}
