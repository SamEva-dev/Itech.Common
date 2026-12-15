const {test,before}=require('node:test');
const assert=require('node:assert/strict');
const {webcrypto}=require('node:crypto');
const {AuthGateSessionCore}=require('../.test-dist/authgate-session-core.js');
const {AuthGateAccessTransport}=require('../.test-dist/authgate-access-transport.js');
const {AuthGateOidcClient,AuthGateProtocolError}=require('../.test-dist/authgate-oidc.js');
const {validateAuthGateConfig}=require('../.test-dist/authgate-config.js');
const {AuthGateErrorCode:E}=require('../.test-dist/authgate-contracts.js');
const now=1780000000000;
const config=validateAuthGateConfig({authority:'https://auth.example.invalid/',clientId:'pilot-web',apiAudience:'api://pilot',scope:'openid profile email offline_access',appOrigin:'https://app.example.invalid',redirectUri:'https://app.example.invalid/auth/callback',apiBaseUrl:'https://api.example.invalid/api'});
const nonce='a'.repeat(43), original={token:'renew-old',nonce}, next={token:'renew-new',nonce};
const initial=(renewal=original)=>({accessToken:'access-old',expiresIn:600,identity:{subject:'user-id'},returnUrl:'/',renewal});
const replacement=(patch={})=>({accessToken:'access-new',expiresIn:600,identity:{subject:'user-id'},renewal:next,...patch});
const settle=async()=>{for(let i=0;i<16;i++)await Promise.resolve();};
function core(opts={}){
 let wall=now,mono=0,epoch='epoch',count=0,redirects=0,clears=0;const jobs=new Map(),published=[];let seq=0,signal;
 const clock={now:()=>wall,monotonic:()=>mono,schedule:(cb,ms)=>{const id=++seq;jobs.set(id,{cb,at:mono+ms});return()=>jobs.delete(id);}};
 const oidc={start:async()=>{redirects++;},cancelPending:()=>clears++,complete:async()=>opts.initial??initial(),refresh:async(c,s,a)=>{count++;signal=a;assert.equal(s,'user-id');return opts.refresh?opts.refresh(c,s,a):replacement();}};
 if(opts.noRefresh) delete oidc.refresh;
 const session=new AuthGateSessionCore(oidc,clock,s=>published.push(s),()=>epoch);
 return {session,published,get signal(){return signal;},get count(){return count;},get redirects(){return redirects;},get clears(){return clears;},get jobs(){return jobs.size;},logoutElsewhere(){epoch='changed';},async advance(ms,fire=true){wall+=ms;mono+=ms;if(fire) for(const [id,j] of [...jobs])if(j.at<=mono&&jobs.delete(id))j.cb();await settle();}};
}
test('anticipates expiry, rotates in memory and preserves the exact session generation',async()=>{
 const h=core();await h.session.complete();const generation=h.session.state;
 await h.advance(504999);assert.equal(h.count,0);await h.advance(1);
 assert.equal(h.count,1);assert.equal(h.session.getAccessToken(),'access-new');assert.equal(h.session.state,generation);assert.equal(h.published.at(-1),generation);
 assert.equal(h.redirects,0);assert.equal(h.session.invalidateIfCurrent('access-old'),false);assert.equal(h.jobs,1);
 assert.ok(!JSON.stringify(h.published).includes('renew-'));assert.ok(!JSON.stringify(h.published).includes('access-'));
});
test('one exchange across timer and concurrent token readers',async()=>{
 let resolve;const h=core({refresh:()=>new Promise(r=>resolve=r)});await h.session.complete();await h.advance(505000,false);
 for(let i=0;i<20;i++)assert.equal(h.session.getAccessToken(),'access-old');await settle();assert.equal(h.count,1);
 await h.advance(1000);assert.equal(h.count,1);resolve(replacement());await settle();assert.equal(h.session.getAccessToken(),'access-new');
});
test('repeated rotations use the newest credential only',async()=>{
 const used=[];const h=core({refresh:c=>{used.push(c.token);const n=used.length;return replacement({accessToken:'access-'+n,renewal:{token:'renew-'+n,nonce}});}});
 await h.session.complete();for(let i=0;i<8;i++)await h.advance(505000);assert.equal(h.session.state.status,'authenticated');
 assert.deepEqual(used,['renew-old','renew-1','renew-2','renew-3','renew-4','renew-5','renew-6','renew-7']);assert.equal(h.redirects,0);
});
test('ambiguous network error never reuses a possibly redeemed refresh token',async()=>{
 const h=core({refresh:()=>{throw new AuthGateProtocolError(E.OidcUnavailable);}});await h.session.complete();await h.advance(505000);assert.equal(h.session.getAccessToken(),'access-old');
 await h.advance(30000);h.session.getAccessToken();await settle();assert.equal(h.count,1);await h.advance(60000);assert.equal(h.session.state.status,'expired');assert.equal(h.session.getAccessToken(),null);assert.equal(h.redirects,0);
});
test('definitive invalid grant expires session immediately',async()=>{const h=core({refresh:()=>{throw new AuthGateProtocolError(E.SessionExpired);}});await h.session.complete();await h.advance(505000);assert.equal(h.session.state.status,'expired');assert.equal(h.session.getAccessToken(),null);assert.equal(h.jobs,0);});
test('subject mismatch fails closed',async()=>{const h=core({refresh:()=>replacement({identity:{subject:'other'}})});await h.session.complete();await h.advance(505000);assert.equal(h.session.state.status,'unavailable');assert.equal(h.session.getAccessToken(),null);});
test('refresh token must rotate',async()=>{const h=core({refresh:()=>replacement({renewal:original})});await h.session.complete();await h.advance(505000);assert.equal(h.session.state.status,'unavailable');});
test('logout aborts in-flight renewal and late result cannot resurrect a session',async()=>{let resolve;const h=core({refresh:()=>new Promise(r=>resolve=r)});await h.session.complete();await h.advance(505000);h.session.clearLocal();assert.equal(h.signal.aborted,true);resolve(replacement());await settle();assert.equal(h.session.state.status,'anonymous');assert.equal(h.session.getAccessToken(),null);assert.equal(h.jobs,0);});
test('logout from other tab prevents a late rotation',async()=>{let resolve;const h=core({refresh:()=>new Promise(r=>resolve=r)});await h.session.complete();await h.advance(505000);h.logoutElsewhere();resolve(replacement());await settle();assert.equal(h.session.state.status,'anonymous');assert.equal(h.jobs,0);});
test('expired sleeping tab cannot silently resurrect itself',async()=>{const h=core();await h.session.complete();await h.advance(600000,false);assert.equal(h.session.getAccessToken(),null);assert.equal(h.session.state.status,'expired');assert.equal(h.count,0);});
test('old clients with no renewable grant follow the original expiration behavior',async()=>{const h=core({initial:{...initial(),renewal:undefined}});await h.session.complete();await h.advance(505000);assert.equal(h.count,0);await h.advance(90000);assert.equal(h.session.state.status,'expired');});
test('old SDK adapter without refresh never schedules an exchange',async()=>{const h=core({noRefresh:true});await h.session.complete();await h.advance(595000);assert.equal(h.session.state.status,'expired');assert.equal(h.count,0);});
let pair,jwk;
before(async()=>{pair=await webcrypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);jwk={...await webcrypto.subtle.exportKey('jwk',pair.publicKey),kid:'k',use:'sig',alg:'RS256'};});
async function idToken(claims={}){
 const enc=v=>Buffer.from(JSON.stringify(v)).toString('base64url');
 const h=enc({alg:'RS256',kid:'k',typ:'JWT'}),p=enc({iss:config.authority,aud:config.clientId,sub:'user-id',iat:now/1000,exp:now/1000+300,...claims});
 return h+'.'+p+'.'+Buffer.from(await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5',pair.privateKey,Buffer.from(h+'.'+p))).toString('base64url');
}
function browser(tokenResponse, cfg=config){
 const calls=[],store=new Map();let navigation='',current=cfg.appOrigin+'/',epoch='first';
 const adapter={storage:{getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)},crypto:webcrypto,currentUrl:()=>current,replaceUrl:path=>current=cfg.appOrigin+path,navigate:url=>navigation=url,now:()=>now,logoutEpoch:()=>epoch,
 fetch:async(url,init)=>{calls.push({url,init});if(url===cfg.authority+'connect/token')return tokenResponse(init);if(url===cfg.authority+'.well-known/openid-configuration')return Response.json({issuer:cfg.authority,authorization_endpoint:cfg.authority+'connect/authorize',token_endpoint:cfg.authority+'connect/token',jwks_uri:cfg.authority+'.well-known/jwks'});if(url===cfg.authority+'.well-known/jwks')return Response.json({keys:[jwk]});assert.fail('wrong endpoint');}};
 return {client:new AuthGateOidcClient(cfg,adapter),calls,store,adapter,callback(){const u=new URL(navigation);current=cfg.redirectUri+'?'+new URLSearchParams({code:'code',state:u.searchParams.get('state'),iss:cfg.authority});return u.searchParams.get('nonce');},get navigation(){return navigation;},changeEpoch(){epoch='second';}};
}
const token=(extra={})=>({access_token:'access-new',refresh_token:'renew-new',token_type:'Bearer',expires_in:600,...extra});
test('refresh calls trusted token endpoint once, with no cookies, persistence, redirect or added scope',async()=>{
 const b=browser(()=>Response.json(token()));const r=await b.client.refresh(original,'user-id');assert.equal(r.accessToken,'access-new');assert.equal(r.renewal.token,'renew-new');assert.equal(b.calls.length,1);
 const {url,init}=b.calls[0];assert.equal(url,config.authority+'connect/token');assert.deepEqual([...init.body.entries()],[['grant_type','refresh_token'],['client_id','pilot-web'],['refresh_token','renew-old']]);assert.equal(init.credentials,'omit');assert.equal(init.redirect,'error');assert.equal(init.cache,'no-store');assert.equal(b.store.size,0);assert.equal(b.navigation,'');
});
test('initial signed callback accepts a refresh credential only with offline_access',async()=>{
 let n;const b=browser(async()=>Response.json(token({id_token:await idToken({nonce:n})})));await b.client.start('/');n=b.callback();const r=await b.client.complete();assert.equal(r.renewal.token,'renew-new');assert.equal(r.renewal.nonce,n);assert.equal(b.store.size,0);
});
test('onboarding callback without refresh token still succeeds',async()=>{
 let n;const b=browser(async()=>Response.json(token({refresh_token:undefined,id_token:await idToken({nonce:n})})));await b.client.start('/');n=b.callback();assert.equal((await b.client.complete()).renewal,undefined);
});
test('explicitly disabled scope rejects refresh without network request',async()=>{const cfg=validateAuthGateConfig({...config,scope:'openid profile email'});const b=browser(()=>assert.fail('network'),cfg);await assert.rejects(b.client.refresh(original,'user-id'));assert.equal(b.calls.length,0);});
test('platform validation never enables renewable browser grants',async()=>{const cfg=validateAuthGateConfig({...config,sessionValidation:'platform'});const b=browser(()=>assert.fail('network'),cfg);await assert.rejects(b.client.refresh(original,'user-id'));assert.equal(b.calls.length,0);});
test('optional signed refresh ID token without nonce accepted for same subject',async()=>{const b=browser(async()=>Response.json(token({id_token:await idToken()})));assert.equal((await b.client.refresh(original,'user-id')).identity.subject,'user-id');});
for(const [name,claims] of [['changed subject',{sub:'other'}],['changed nonce',{nonce:'other'}],['changed audience',{aud:'other'}],['changed issuer',{iss:'https://evil.invalid/'}]])test('rejects refresh ID token with '+name,async()=>{const b=browser(async()=>Response.json(token({id_token:await idToken(claims)})));await assert.rejects(b.client.refresh(original,'user-id'),e=>e.code===E.OidcResponseInvalid);});
for(const [name,extra] of [['unrotated credential',{refresh_token:'renew-old'}],['missing refresh token',{refresh_token:undefined}],['expanded scope',{scope:'openid offline_access admin'}],['missing offline scope',{scope:'openid'}],['wrong token type',{token_type:'Basic'}],['invalid TTL',{expires_in:0}]])test('rejects '+name,async()=>{const b=browser(()=>Response.json(token(extra)));await assert.rejects(b.client.refresh(original,'user-id'),e=>e.code===E.OidcResponseInvalid);});
for(const status of [400,401,403,429,503])test('classifies refresh HTTP '+status+' with no replay',async()=>{const b=browser(()=>new Response('error',{status}));await assert.rejects(b.client.refresh(original,'user-id'),e=>e.code===([400,401,403].includes(status)?E.SessionExpired:E.OidcUnavailable));assert.equal(b.calls.length,1);});
test('a cross-tab logout during token exchange rejects result',async()=>{let b; b=browser(()=>{b.changeEpoch();return Response.json(token());});await assert.rejects(b.client.refresh(original,'user-id'),e=>e.code===E.SessionCancelled);});
const endpoint={bootstrapUrl:config.apiBaseUrl+'/session/bootstrap',contextUrl:config.apiBaseUrl+'/session/context'};
test('access discovery repeats once after same-generation rotation, preserving the workspace and idempotency key',async()=>{
 let token='old';const generation={status:'authenticated',identity:{subject:'user-id'}},calls=[];
 const session={state:()=>generation,getAccessToken:()=>token,invalidateIfCurrent:()=>assert.fail('stale denial')};
 const transport=new AuthGateAccessTransport(config,endpoint,session,async(url,init)=>{calls.push(init);if(calls.length===1){token='new';return new Response('',{status:401});}return Response.json({verified:true});});
 assert.deepEqual(await transport.load({subject:'user-id',workspaceId:'org',signal:new AbortController().signal}),{verified:true});assert.equal(calls.length,2);assert.equal(calls[0].headers.Authorization,'Bearer old');assert.equal(calls[1].headers.Authorization,'Bearer new');assert.equal(calls[0].headers['Idempotency-Key'],calls[1].headers['Idempotency-Key']);assert.equal(calls[0].body,calls[1].body);
});
test('access discovery does not replay across an actual session replacement',async()=>{
 let token='old',generation={status:'authenticated',identity:{subject:'user-id'}},calls=0;const session={state:()=>generation,getAccessToken:()=>token,invalidateIfCurrent:()=>false};
 const transport=new AuthGateAccessTransport(config,endpoint,session,async()=>{calls++;token='new';generation={status:'authenticated',identity:{subject:'user-id'}};return Response.json({});});await assert.rejects(transport.load({subject:'user-id',workspaceId:null,signal:new AbortController().signal}));assert.equal(calls,1);
});
const {AuthGateSessionMonitor,verifyAuthGateSession}=require('../.test-dist/authgate-session-monitor.js');
function probe(verify,retry=true){let now=0,id=0;const jobs=new Map(),invalid=[];const clock={now:()=>now,schedule(cb,ms){const key=++id;jobs.set(key,{at:now+ms,cb});return()=>jobs.delete(key);}};const monitor=new AuthGateSessionMonitor(clock,verify,(token,result)=>invalid.push([token,result]),retry);return {monitor,invalid,async advance(ms){now+=ms;for(;;){const job=[...jobs].filter(([,v])=>v.at<=now).sort((a,b)=>a[1].at-b[1].at)[0];if(!job)break;jobs.delete(job[0]);job[1].cb();await settle();}}};}
test('pilot monitor retries one transient network failure and recovers',async()=>{let calls=0;const p=probe(async()=>++calls===1?'temporary':'active');p.monitor.bind('token','user');await p.advance(0);assert.equal(calls,1);assert.deepEqual(p.invalid,[]);await p.advance(1000);assert.equal(calls,2);assert.deepEqual(p.invalid,[]);p.monitor.destroy();});
test('persistent monitor failure remains fail closed after one retry',async()=>{let calls=0;const p=probe(async()=>{calls++;return 'temporary';});p.monitor.bind('token','user');await p.advance(0);await p.advance(1000);assert.equal(calls,2);assert.deepEqual(p.invalid,[['token','unavailable']]);});
test('pilot monitor does not delay a definitive denial or invalid response',async()=>{for(const status of ['denied','unavailable']){const p=probe(async()=>status);p.monitor.bind('token','user');await p.advance(0);assert.deepEqual(p.invalid,[['token',status]]);}});
test('temporary monitor timeout is bounded to one retry',async()=>{let calls=0;const p=probe(()=>{calls++;return new Promise(()=>{});});p.monitor.bind('token','user');await p.advance(0);await p.advance(5000);assert.deepEqual(p.invalid,[]);await p.advance(1000);await p.advance(5000);assert.equal(calls,2);assert.deepEqual(p.invalid,[['token','unavailable']]);});
test('monitor distinguishes pilot transient responses without weakening other clients',async()=>{const signal=new AbortController().signal;const legacy=validateAuthGateConfig({...config,scope:'openid profile email'});const platform=validateAuthGateConfig({...config,sessionValidation:'platform'});for(const cfg of [config,legacy,platform]){const expected=cfg===config?'temporary':'unavailable';assert.equal(await verifyAuthGateSession(cfg,'abc','u',async()=>new Response('',{status:503}),signal),expected);assert.equal(await verifyAuthGateSession(cfg,'abc','u',async()=>{throw new TypeError('network');},signal),expected);assert.equal(await verifyAuthGateSession(cfg,'abc','u',async()=>new Response('',{status:401}),signal),'denied');assert.equal(await verifyAuthGateSession(cfg,'abc','u',async()=>new Response('{',{headers:{'content-type':'application/json'}}),signal),'unavailable');}});
