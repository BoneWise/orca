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
  if (!shots) return
  const session = await page.context().newCDPSession(page)
  try {
    const result = await session.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false})
    fs.writeFileSync(path.join(shots,label+'-'+name+'.png'),Buffer.from(result.data,'base64'))
  } catch (error) { report('screenshot '+name,{blocked:error.name}) }
  finally { await session.detach() }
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
  for (let i=0; i<2; i++) if (await page.getByRole('menu').count()) await page.keyboard.press('Escape')
  let trigger = page.getByRole('button',{name:new RegExp('Open '+provider+' details and account switcher','i')})
  if (!(await trigger.count())) {
    await page.getByRole('button',{name:'Usage',exact:true}).first().click()
    trigger = page.getByRole('menu').first().getByRole('menuitem').filter({hasText:new RegExp(provider,'i')}).first()
    await trigger.press('ArrowRight')
    await page.getByRole('menu').nth(1).waitFor()
  } else {
    await trigger.first().click()
  }
  const menu = page.getByRole('menu').last()
  await menu.waitFor()
  return menu
}
async function selectMenu(provider, who) {
  const menu = await openMenu(provider)
  await menu.locator('[data-variant="account-row"]').filter({hasText:who}).last().press('Enter')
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
  for (const label of ['Got it','Stay in terminal','Not now','Dismiss notice']) {
    const button = page.getByRole('button',{name:label,exact:true}).first()
    if (await button.isVisible()) await button.click({timeout:1800}).catch(()=>{})
  }
  if (mode === 'diagnose') {
    console.log((await page.locator('body').innerText()).slice(0,3000))
    console.log(await page.getByRole('button').evaluateAll(nodes=>nodes.map(n=>n.getAttribute('aria-label') || n.getAttribute('title') || n.textContent).filter(Boolean).slice(-60)))
    await check('diagnose menu', async()=>{
      const menu = await openMenu('Codex')
      console.log((await menu.innerText()).slice(0,1600))
      console.log(await page.getByRole('menu').count())
      await shot('diagnose')
      return 'captured'
    })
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
  if (mode !== 'save') {
    await page.evaluate(async()=>{
      const state = window.__store.getState()
      const target = {runtime:'host',wslDistro:null}
      await Promise.allSettled([state.refreshCodexRateLimitsForTarget(target),state.refreshClaudeRateLimitsForTarget(target)])
    })
  }
  if (mode !== 'save') for (const provider of ['Codex','Claude']) {
    await check(provider+' menu',async()=>{
      const menu = await openMenu(provider)
      await menu.getByText(provider.toLowerCase()+'-b@example.invalid',{exact:false}).first().waitFor()
      await shot(provider+'-menu')
      const rows = await menu.getByRole('menuitem').evaluateAll(nodes=>nodes.map(node=>({
        label:(node.getAttribute('title') ?? '')+' '+node.textContent,
        checked:node.getAttribute('aria-current')==='true'
      })))
      assert(rows.length)
      await page.keyboard.press('Escape')
      return rows.map(r=>({label:r.label.match(/(?:codex|claude)-[ab]@example\.invalid|System default|Manage accounts|Usage unavailable|Signed out|Accounts|Used|Left/i)?.[0] ?? 'other',checked:r.checked}))
    })
  }
  if (mode !== 'save') await check('Restart Codex terminal',async()=>{
    const worktree = await page.evaluate(async folder=>{
      const call = (method, params) => window.api.runtime.call({method,params})
      await call('repo.add',{path:folder,kind:'folder',displayName:'Fixture Folder'})
      const listed = await call('worktree.list',{})
      const worktree = listed.result?.worktrees[0]?.id
      if (!worktree) return null
      const launch = await call('agent.launch',{agent:'codex',surface:'terminal',presentation:'focused',target:{kind:'existing',worktree}})
      return launch.ok ? worktree : null
    },join('project'))
    assert(worktree)
    const launchHomes = () => fs.existsSync(join('bin','terminal-homes')) ? fs.readFileSync(join('bin','terminal-homes'),'utf8').trimEnd().split('\n') : []
    async function waitForHome(after, expected) {
      for (let attempt=0; attempt<45; attempt++) {
        const homes=launchHomes().slice(after)
        if (homes.some(home=>expected.some(suffix=>home.endsWith(suffix)))) return
        await delay(150)
      }
      throw Error('Stand-in did not start with the selected account home')
    }
    await waitForHome(0,['/codex-a/home'])
    const notice = page.getByRole('button',{name:'Restart',exact:true})
    for (const name of ['codex-b@example.invalid','System default']) {
      await selectMenu('Codex',name)
      for (let attempt=0; attempt<30; attempt++) {
        if ((await list()).codex.active === (name.startsWith('codex')?'codex-b':null)) break
        await delay(120)
      }
      assert.equal((await list()).codex.active,name.startsWith('codex')?'codex-b':null,'Menu did not select the target')
      for (let i=0; i<2; i++) if (await page.getByRole('menu').count()) await page.keyboard.press('Escape')
      await notice.waitFor()
      await shot(name.startsWith('codex')?'restart-b':'restart-system')
      const offset = launchHomes().length
      await notice.click()
      await waitForHome(offset,name.startsWith('codex')?['/codex-b/home']:['/codex','/.codex'])
      await notice.waitFor({state:'hidden'})
      assert.equal((await list()).codex.active,name.startsWith('codex')?'codex-b':null)
    }
    return 'Restart notice and restart action observed for both targets'
  })
  async function openSettings() {
    for (let i=0; i<2; i++) if (await page.getByRole('menu').count()) await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await page.evaluate(()=>{
      const s = window.__store.getState()
      s.openSettingsTarget({pane:'accounts',repoId:null})
      s.openSettingsPage()
    })
  }
  async function providerSettings(p) {
    const section=page.locator('#accounts-'+p)
    const collapsed=section.locator('button[aria-expanded="false"]').first()
    if (await collapsed.isVisible()) await collapsed.click()
    return section
  }
  if (mode !== 'save') await check('Settings',async()=>{
    await openSettings()
    const settings = {}
    for (const p of ['codex','claude']) {
      const section=await providerSettings(p)
      await section.getByText(p+'-b@example.invalid',{exact:false}).first().waitFor()
      settings[p] = await section.locator('[data-account-card]').evaluateAll(nodes=>nodes.map(n=>({
        label:n.getAttribute('data-saved-account') || (n.textContent.includes('System default') ? 'System default' : 'other'),
        current:n.hasAttribute('data-current')
      })))
      await shot(p+'-settings')
    }
    return settings
  })
  if (mode !== 'save') await check('Codex usage routing',async()=>{
    const events = () => fs.readFileSync(join('bin','provider-events.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line))
    for (const id of ['codex-a','codex-b']) {
      const offset=events().length
      const observed=await page.evaluate(async id=>{
        await window.api.codexAccounts.select({accountId:id})
        const r=await window.api.rateLimits.refreshCodexForTarget({runtime:'host',wslDistro:null})
        return r.codex?.session?.usedPercent
      },id)
      assert.equal(observed,100)
      assert(events().slice(offset).some(e=>e.event==='account/rateLimits/read' && e.environment.CODEX_HOME?.endsWith('/'+id+'/home')))
    }
    return 'Fresh app-server readings used the selected A and B homes'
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
    await openSettings()
    for (const p of ['codex','claude']) {
      const section=await providerSettings(p)
      const row=section.locator('[data-saved-account="'+p+'-a"]')
      await row.getByRole('button',{name:/More actions for/i}).click()
      await page.getByRole('menuitem',{name:'Remove…'}).click()
      await page.getByRole('button',{name:'Remove account',exact:true}).click()
      await row.waitFor({state:'detached'})
    }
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
