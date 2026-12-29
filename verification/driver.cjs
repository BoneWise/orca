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
let incomplete = false
const delay = (ms) => new Promise(resolve=>setTimeout(resolve,ms))
async function check(name, work) {
  try { report(name, await work()) }
  catch (error) { incomplete = true; report(name, {blocked:hosted ? error.name : error.message.split('\n')[0]}) }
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
    assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted')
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
  const onboarding = page.getByRole('button',{name:/skip for now|continue without|finish setup/i}).first()
  if (await onboarding.isVisible()) await onboarding.click()
  if (mode === 'diagnose') {
    console.log((await page.locator('body').innerText()).slice(0,3000))
    console.log(await page.getByRole('button').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('aria-label') || n.getAttribute('title') || n.textContent).filter(Boolean).slice(-60)))
    await shot('diagnose')
    return
  }
  if (mode === 'reset' || mode === 'timeout') {
    await check(mode, async () => {
      fs.writeFileSync(join('bin','provider-control.json'),JSON.stringify({timeoutFirstSpend:mode==='timeout'}))
      const snapshot = (refresh) => page.evaluate(async refresh => {
        const r = window.api.rateLimits
        const {codex} = refresh ? await r.refreshCodexForTarget({runtime:'host',wslDistro:null}) : await r.get()
        return {used:codex?.session?.usedPercent, credits:codex?.rateLimitResetCredits?.availableCount, status:codex?.status}
      },refresh)
      const before = await snapshot(true)
      assert.equal(before.used,100,JSON.stringify(before))
      assert.equal(before.credits,1,JSON.stringify(before))
      const consume = () => page.evaluate(async () => {
        try { return (await window.api.rateLimits.consumeCodexResetCredit()).outcome }
        catch { return 'rejected' }
      })
      const first = await consume()
      let retry = null
      if (mode==='timeout') {
        assert.equal(first,'rejected')
        retry = await consume()
      }
      const after = await snapshot(true)
      const events = fs.readFileSync(join('bin','provider-events.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line)).filter(e=>e.event==='consume')
      const proof = {before, first, retry, after, attempts:events.length, spends:events.filter(e=>e.freshSpend).length, sameKey:new Set(events.map(e=>e.key)).size===1}
      report(mode+' observations',proof)
      assert.equal(proof.spends,1)
      assert.equal(proof.attempts,mode==='timeout'?2:1)
      assert(proof.sameKey)
      assert.equal(after.used,0)
      assert.equal(after.credits,0)
      return proof
    })
    return
  }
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
  await check('Restart Codex terminal',async()=>{
    const worktree = await page.evaluate(async folder=>{
      const call = (method, params) => window.api.runtime.call({method,params})
      await call('repo.add',{path:folder,kind:'folder',displayName:'Fixture Folder'})
      const listed = await call('worktree.list',{})
      const worktree = listed.result?.worktrees[0]?.id
      if (!worktree) return null
      const launch = await call('agent.launch',{agent:'codex',surface:'terminal',target:{kind:'existing',worktree}})
      return launch.ok ? worktree : null
    },join('project'))
    assert(worktree)
    const notice = page.getByRole('button',{name:'Restart',exact:true})
    for (const name of ['codex-b@example.invalid','System default']) {
      await selectMenu('Codex',name)
      await notice.waitFor()
      await shot(name.startsWith('codex')?'restart-b':'restart-system')
      await notice.click()
      await notice.waitFor({state:'hidden'})
      assert.equal((await list()).codex.active,name.startsWith('codex')?'codex-b':null)
    }
    return 'Restart notice and restart action observed for both targets'
  })
  await check('Settings',async()=>{
    await page.evaluate(()=>{
      const s = window.__store.getState()
      s.openSettingsTarget({pane:'accounts',repoId:null})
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
  process.exit(process.exitCode || Number(incomplete))
})
