const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const {chromium, _electron} = require(path.join(process.cwd(),'node_modules/playwright-core'))
const [label, root, mode, cdp] = process.argv.slice(2)
const shots = process.env.FIXTURE_SHOTS
const hosted = process.platform === 'darwin'
const report = (name, result) => console.log('ACCOUNT_RECEIPT '+JSON.stringify({label,name,result}))
const join = (...parts) => path.join(root,...parts)
let page, electron, browser
const delay = (ms) => new Promise(resolve=>setTimeout(resolve,ms))
async function check(name, work) {
  try { report(name, await work()) }
  catch (error) { report(name, {blocked:hosted ? error.name : error.message.split('\n')[0]}) }
}
async function shot(name) {
  if (shots) await page.screenshot({path:path.join(shots,label+'-'+name+'.png'),timeout:6000})
}
async function list() {
  return page.evaluate(async () => {
    const results = {}
    for (const p of ['codex','claude']) {
      const a = await window.api[p+'Accounts'].list()
      results[p] = {active:a.activeAccountId, accounts:a.accounts.map(x=>x.email)}
    }
    return results
  })
}
async function openMenu(provider) {
  await page.keyboard.press('Escape')
  let trigger = page.getByRole('button',{name:new RegExp('Open '+provider+' details and account switcher','i')})
  if (!(await trigger.count())) {
    await page.getByRole('button',{name:'Usage',exact:true}).first().click()
    trigger = page.getByText(provider,{exact:true}).last()
    await trigger.hover()
  } else {
    await trigger.first().click()
  }
  const menu = page.getByRole('menu').last()
  await menu.waitFor()
  return menu
}
async function selectMenu(provider, who) {
  const menu = await openMenu(provider)
  await menu.getByText(who,{exact:false}).last().click()
  await page.keyboard.press('Escape')
}
async function main() {
  if (hosted) {
    assert(process.env.GITHUB_ACTIONS === 'true' && process.env.FIXTURE_RUNNER_ENVIRONMENT === 'github-hosted')
    electron = await _electron.launch({args:[process.cwd(),'--password-store=basic'],env:{
      HOME:process.env.HOME,USER:process.env.USER,LOGNAME:process.env.LOGNAME,SHELL:'/bin/bash',
      PATH:[join('bin'),path.dirname(process.execPath),'/usr/bin','/bin','/usr/sbin','/sbin'].join(':'),
      ...(process.env.SECURITYSESSIONID ? {SECURITYSESSIONID:process.env.SECURITYSESSIONID} : {}),
      TMPDIR:join('tmp'),CLAUDE_CONFIG_DIR:join('claude'),CODEX_HOME:join('codex'),
      ORCA_E2E_HOME_DIR:process.env.HOME,ORCA_E2E_USER_DATA_DIR:join('data'),
      ORCA_DISABLE_MACOS_LOGIN_SHELL:'1',ORCA_BACKGROUND_LAUNCH:'1',ORCA_TELEMETRY_DISABLED:'1',
      ORCA_E2E_HEADLESS:'1',NODE_ENV:'development'
    },timeout:45000})
    page = await electron.firstWindow({timeout:30000})
    assert(await electron.evaluate(({app},data)=>app.getPath('userData')===data,join('data')))
  } else {
    browser = await chromium.connectOverCDP('http://127.0.0.1:'+cdp,{timeout:15000})
    page = browser.contexts()[0].pages()[0]
  }
  page.setDefaultTimeout(6500)
  await page.setViewportSize({width:1440,height:900})
  await page.waitForFunction(()=>window.__store && window.api?.codexAccounts,{},{timeout:25000})
  const later = page.getByText('Set up later',{exact:true}).first()
  if (await later.isVisible()) await later.click()
  await check('saved accounts', async () => {
    const observed = await list()
    assert.equal(observed.codex.accounts.length,2)
    assert.equal(observed.claude.accounts.length,2)
    return observed
  })
  if (mode === 'reopen') return
  for (const provider of ['Codex','Claude']) {
    await check(provider+' menu',async()=>{
      const menu = await openMenu(provider)
      await menu.getByText(provider.toLowerCase()+'-b@example.invalid',{exact:false}).first().waitFor()
      await shot(provider+'-menu')
      const rows = await menu.getByRole('menuitem').evaluateAll(nodes=>nodes.map(node=>({
        label:node.getAttribute('aria-label') || node.textContent,
        checked:node.getAttribute('aria-checked') || Boolean(node.querySelector('[class*="lucide-check"]'))
      })))
      assert(rows.length)
      await page.keyboard.press('Escape')
      return rows.map(r=>({label:r.label.match(/(?:codex|claude)-[ab]@example\.invalid|System default|Manage accounts/i)?.[0] ?? 'other',checked:r.checked}))
    })
  }
  await check('Settings',async()=>{
    await page.evaluate(()=>{
      const s = window.__store.getState()
      s.openSettingsTarget({pane:'accounts'})
      s.openSettingsPage()
    })
    for (const p of ['codex','claude']) await page.getByText(p+'-b@example.invalid',{exact:false}).first().waitFor()
    await shot('settings')
    return 'Both fixture account sections rendered'
  })
  await check('Save profile',async()=>{
    await page.evaluate(async()=>{
      await window.api.codexAccounts.select({accountId:'codex-b'})
      await window.api.claudeAccounts.select({accountId:'claude-b'})
    })
    const selected = await list()
    assert.equal(selected.codex.active,'codex-b')
    assert.equal(selected.claude.active,'claude-b')
    return selected
  })
  if (mode==='save') return
  await check('System default',async()=>{
    for (const p of ['Codex','Claude']) {
      await selectMenu(p,'System default')
      const selected = await list()
      assert.equal(selected[p.toLowerCase()].active,null)
      await openMenu(p)
      await shot(p+'-system')
      await page.keyboard.press('Escape')
    }
    return 'Both selected'
  })
  await check('Remove',async()=>{
    await page.evaluate(async() => {
      for (const p of ['codex','claude']) await window.api[p+'Accounts'].remove({accountId:p+'-a'})
    })
    const observed=await list()
    assert.deepEqual(observed.codex.accounts,['codex-b@example.invalid'])
    assert.deepEqual(observed.claude.accounts,['claude-b@example.invalid'])
    return observed
  })
}
main().catch(error=>{
  report('driver',{blocked:hosted ? error.name : error.message.split('\n')[0]})
  process.exitCode=1
}).finally(async()=>{
  if (electron) await Promise.race([electron.close().catch(()=>{}),delay(7500)])
  if (browser) await browser.close()
  process.exit(process.exitCode ?? 0)
})
