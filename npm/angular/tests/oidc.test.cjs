const {test,before} = require('node:test');
const assert = require('node:assert/strict');
const {webcrypto,createHash} = require('node:crypto');
const {validateAuthGateConfig:validate} = require('../.test-dist/authgate-config.js');
const {AuthGateOidcClient} = require('../.test-dist/authgate-oidc.js');
const base = {authority:'https://auth.example.invalid/',clientId:'example-web',apiAudience:'api://example',scope:'openid profile email',appOrigin:'https://app.example.invalid',redirectUri:'https://app.example.invalid/auth/callback',apiBaseUrl:'https://api.example.invalid/'};
const config = validate(base);
const now = 1780000000000;
let pair,jwk;
before(async()=>{pair=await webcrypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);jwk={...await webcrypto.subtle.exportKey('jwk',pair.publicKey),kid:'key1',use:'sig',alg:'RS256'};});
const enc = v=>Buffer.from(JSON.stringify(v)).toString('base64url');
async function jwt(nonce,claims={},headers={},badSignature=false){
  const h=enc({alg:'RS256',kid:'key1',typ:'JWT',...headers});
  const p=enc({iss:config.authority,aud:config.clientId,sub:'user-id',nonce,iat:now/1000,exp:now/1000+300,...claims});
  const signature=Buffer.from(await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5',pair.privateKey,Buffer.from(h+'.'+p)));
  if(badSignature)signature[0]^=1;
  return h+'.'+p+'.'+signature.toString('base64url');
}
function harness(opts={}){
 const store=new Map(), calls=[]; let current=base.appOrigin+'/login', navigation='', time=now;
 const authorizationUrl=()=>{const u=new URL(navigation);return u.pathname==='/oidc/session/login'?new URL(u.searchParams.get('returnUrl'),u.origin):u;};
 const browser={storage:{getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)},crypto:webcrypto,currentUrl:()=>current,replaceUrl:p=>{current=base.appOrigin+p;},navigate:u=>navigation=u,now:()=>time,
 fetch:async(url,init)=>{calls.push({url,init}); if(url===base.authority+'connect/token'){
   if(opts.failToken) return new Response('error',{status:503});
   const nonce=authorizationUrl().searchParams.get('nonce');
   const id=await jwt(nonce,opts.claims,opts.headers,opts.badSignature);
   return Response.json({access_token:'opaque-access-token',id_token:id,token_type:'Bearer',expires_in:600,...opts.token});
 } if(url===base.authority+'.well-known/openid-configuration') return Response.json({issuer:base.authority,authorization_endpoint:base.authority+'connect/authorize',token_endpoint:base.authority+'connect/token',jwks_uri:base.authority+'.well-known/jwks',...(navigation ? opts.discovery : opts.probeDiscovery)});
 if(url===base.authority+'.well-known/jwks')return Response.json({keys:opts.keys?opts.keys(jwk):[jwk]});
 throw new Error('unexpected network');}};
 const client=new AuthGateOidcClient(config,browser);
 return {client,browser,store,calls,url:()=>new URL(navigation),current:()=>current,advance:n=>time+=n,callback:(patch={},fragment='')=>{const q=new URLSearchParams({code:'code123',state:authorizationUrl().searchParams.get('state'),iss:base.authority,...patch});current=base.redirectUri+'?'+q+fragment;},setCurrent:v=>current=v};
}
async function started(opts){const h=harness(opts);await h.client.start('/dashboard?tab=one');h.callback();h.calls.length=0;return h;}
const rejected = p=>assert.rejects(p,e=>e.name==='AuthGateProtocolError' && /^AUTHGATE_OIDC_/.test(e.message));
test('PKCE S256, random state/nonce/verifier and exact routes',async()=>{const h=await started();const q=h.url().searchParams;const tx=JSON.parse([...h.store.values()][0]);assert.equal(h.url().origin,'https://auth.example.invalid');assert.equal(h.url().pathname,'/connect/authorize');assert.equal(q.get('response_type'),'code');assert.equal(q.get('response_mode'),'query');assert.equal(q.get('code_challenge_method'),'S256');assert.equal(q.get('code_challenge'),createHash('sha256').update(tx.verifier).digest('base64url'));assert.equal(new Set([tx.state,tx.nonce,tx.verifier]).size,3);assert.equal(tx.state.length,43);assert.equal(q.has('client_secret'),false);});
test('successful signed callback, no token stored, exact credentials and scrub',async()=>{const h=await started();const result=await h.client.complete();assert.equal(result.identity.subject,'user-id');assert.equal(result.accessToken,'opaque-access-token');assert.equal(result.returnUrl,'/dashboard?tab=one');assert.equal(h.current(),base.redirectUri);assert.equal(h.store.size,0);assert.equal(h.calls.length,3);const request=h.calls[0].init;assert.equal(request.body.get('grant_type'),'authorization_code');assert.equal(request.body.get('code'),'code123');assert.equal(request.body.get('redirect_uri'),base.redirectUri);assert.equal(request.body.get('client_id'),base.clientId);for(const call of h.calls){assert.equal(call.init.redirect,'error');assert.equal(call.init.credentials,'omit');assert.equal(call.init.referrerPolicy,'no-referrer');}});
test('same transaction cannot be exchanged twice concurrently',async()=>{const h=await started();const a=h.client.complete();await rejected(h.client.complete());await a;assert.equal(h.calls.filter(c=>c.url.endsWith('connect/token')).length,1);});
for(const [name,mutate] of [['wrong state',h=>h.callback({state:'bad'})],['wrong issuer',h=>h.callback({iss:'https://bad.invalid/'})],['duplicate code',h=>h.setCurrent(h.current()+'&code=second')],['duplicate state',h=>h.setCurrent(h.current()+'&state=second')],['fragment',h=>h.callback({},'#access_token=secret')],['mixed error and code',h=>h.callback({error:'access_denied'})],['expired transaction',h=>h.advance(600001)],['future transaction',h=>h.advance(-1)],['missing code',h=>h.callback({code:''})],['missing transaction',h=>h.store.clear()],['front channel token',h=>h.setCurrent(h.current()+'&access_token=secret')]])test('rejects '+name+' before network',async()=>{const h=await started();mutate(h);await rejected(h.client.complete());assert.equal(h.calls.length,0);assert.equal(h.store.size,0);assert.equal(h.current(),base.redirectUri);});
test('wrong callback path is not consumed',async()=>{const h=await started();h.setCurrent(base.appOrigin+'/other');await rejected(h.client.complete());assert.equal(h.calls.length,0);assert.equal(h.store.size,1);});
test('return URL cannot leave app',async()=>{const h=harness();await h.client.start('//evil.example.invalid');h.callback();assert.equal((await h.client.complete()).returnUrl,'/');});
for(const [name,opts] of [['wrong nonce',{claims:{nonce:'bad'}}],['wrong ID issuer',{claims:{iss:'https://evil.invalid/'}}],['wrong ID audience',{claims:{aud:'other'}}],['multiple audiences',{claims:{aud:[base.clientId,'other']}}],['wrong azp',{claims:{azp:'other'}}],['expired ID token',{claims:{exp:now/1000}}],['future iat',{claims:{iat:now/1000+31}}],['old iat',{claims:{iat:now/1000-601}}],['future nbf',{claims:{nbf:now/1000+31}}],['empty subject',{claims:{sub:''}}],['wrong at_hash',{claims:{at_hash:'bad'}}],['bad signature',{badSignature:true}],['wrong alg',{headers:{alg:'none'}}],['wrong token type',{headers:{typ:'at+jwt'}}],['external key header',{headers:{jku:'https://evil.invalid'}}],['unknown key',{headers:{kid:'no'}}],['duplicate key',{keys:k=>[k,k]}],['wrong discovery issuer',{discovery:{issuer:'https://evil.invalid/'}}],['wrong discovery token endpoint',{discovery:{token_endpoint:'https://evil.invalid/token'}}],['external JWKS',{discovery:{jwks_uri:'https://evil.invalid/jwks'}}],['missing ID token',{token:{id_token:null}}],['wrong bearer type',{token:{token_type:'Basic'}}],['invalid expiration',{token:{expires_in:-1}}],['failed token request',{failToken:true}]])test('rejects '+name,async()=>{const h=await started(opts);await rejected(h.client.complete());assert.equal(h.store.size,0);assert.equal(h.calls.filter(c=>c.url.endsWith('connect/token')).length,1);assert.ok(h.calls.every(c=>c.url.startsWith(base.authority)));});
test('valid at_hash accepted',async()=>{const hash=createHash('sha256').update('opaque-access-token').digest().subarray(0,16).toString('base64url');const h=await started({claims:{at_hash:hash}});assert.equal((await h.client.complete()).identity.subject,'user-id');});
test('valid error callback exposes only stable code',async()=>{const h=await started();const q=new URLSearchParams({state:h.url().searchParams.get('state'),iss:base.authority,error:'access_denied',error_description:'private information'});h.setCurrent(base.redirectUri+'?'+q);await assert.rejects(h.client.complete(),e=>e.message==='AUTHGATE_OIDC_ACCESS_DENIED');assert.equal(h.calls.length,0);});
test('cancellation before start prevents navigation and persistence',async()=>{const h=harness();const c=new AbortController();c.abort();await assert.rejects(h.client.start('/',c.signal));assert.equal(h.store.size,0);});
test('cancellation during PKCE hashing prevents navigation',async()=>{const h=harness();const c=new AbortController();const p=h.client.start('/',c.signal);c.abort();await assert.rejects(p,e=>e.code==='AUTHGATE_SESSION_CANCELLED');assert.equal(h.store.size,0);});
test('cancelPending removes only this OIDC transaction',async()=>{const h=await started();h.store.set('unrelated','value');h.client.cancelPending();assert.deepEqual([...h.store.entries()],[['unrelated','value']]);await rejected(h.client.complete());assert.equal(h.calls.length,0);});
test('cancelling active callback aborts token exchange and prevents result',async()=>{const h=await started();const c=new AbortController();let signal;h.browser.fetch=async(_url,init)=>{signal=init.signal;return new Promise((_res,rej)=>init.signal.addEventListener('abort',()=>rej(new Error('abort')),{once:true}));};const p=h.client.complete(c.signal);c.abort();await assert.rejects(p);assert.equal(signal.aborted,true);assert.equal(h.store.size,0);});

test('login hint and max_age are confined to the authorization request', async()=>{const h=harness();await h.client.start('/register',undefined,{loginHint:'person@example.invalid',maxAgeSeconds:1});const q=h.url().searchParams;assert.equal(q.get('login_hint'),'person@example.invalid');assert.equal(q.get('max_age'),'1');assert.equal(q.get('client_id'),base.clientId);assert.ok(![...h.store.values()][0].includes('person@example.invalid'));});
test('invalid hint never navigates or stores a transaction',async()=>{const h=harness();await assert.rejects(h.client.start('/',undefined,{loginHint:'a@example.invalid\n'}));assert.equal(h.store.size,0);});
test('invalid max_age rejected',async()=>{const h=harness();await assert.rejects(h.client.start('/',undefined,{maxAgeSeconds:3600}));assert.equal(h.store.size,0);});

 test('unreachable discovery prevents navigation and persistence; retry succeeds',async()=>{const h=harness();const fetch=h.browser.fetch;h.browser.fetch=async()=>{throw new TypeError('network');};await assert.rejects(h.client.start('/'),e=>e.code==='AUTHGATE_OIDC_UNAVAILABLE');assert.equal(h.store.size,0);assert.throws(h.url);h.browser.fetch=fetch;await h.client.start('/');assert.equal(h.url().pathname,'/connect/authorize');});
 test('wrong discovery metadata prevents navigation',async()=>{const h=harness({probeDiscovery:{issuer:'https://wrong.invalid/'}});await assert.rejects(h.client.start('/'),e=>e.code==='AUTHGATE_OIDC_UNAVAILABLE');assert.equal(h.store.size,0);assert.throws(h.url);});
 test('probe uses no credentials or login hint',async()=>{const h=harness();await h.client.start('/',undefined,{loginHint:'person@example.invalid'});assert.equal(h.calls.length,1);assert.equal(h.calls[0].url,base.authority+'.well-known/openid-configuration');assert.equal(h.calls[0].init.credentials,'omit');assert.equal(h.calls[0].init.cache,'no-store');});
 test('503 discovery prevents navigation',async()=>{const h=harness();h.browser.fetch=async()=>new Response('unavailable',{status:503});await assert.rejects(h.client.start('/'),e=>e.code==='AUTHGATE_OIDC_UNAVAILABLE');assert.equal(h.store.size,0);assert.throws(h.url);});

// Manual credentials must not change the default SSO path or its callback validation.
test('interactive login opens first-party form with exact PKCE authorization request', async()=>{
 const h=harness();await h.client.start('/dashboard',undefined,{loginHint:'person@example.invalid',interactiveLogin:true});
 const outer=h.url(),inner=new URL(outer.searchParams.get('returnUrl'),outer.origin);
 const tx=JSON.parse([...h.store.values()][0]);
 assert.equal(outer.origin,'https://auth.example.invalid');assert.equal(outer.pathname,'/oidc/session/login');
 assert.deepEqual([...outer.searchParams.keys()],['returnUrl']);assert.equal(inner.pathname,'/connect/authorize');
 assert.equal(inner.searchParams.get('login_hint'),'person@example.invalid');assert.equal(inner.searchParams.get('client_id'),base.clientId);
 assert.equal(inner.searchParams.get('state'),tx.state);assert.equal(inner.searchParams.get('nonce'),tx.nonce);
 assert.equal(inner.searchParams.get('code_challenge'),createHash('sha256').update(tx.verifier).digest('base64url'));
 assert.equal(inner.searchParams.get('code_challenge_method'),'S256');assert.equal(inner.searchParams.has('prompt'),false);
 assert.equal(inner.searchParams.has('max_age'),false);assert.equal(h.calls.length,1);
 assert.ok(![...h.store.values()][0].includes('person@example.invalid'));
 h.callback();assert.equal((await h.client.complete()).returnUrl,'/dashboard');assert.equal(h.store.size,0);
});
test('interactive callback with wrong state is rejected before exchange',async()=>{const h=harness();await h.client.start('/',undefined,{interactiveLogin:true});h.callback({state:'bad'});h.calls.length=0;await rejected(h.client.complete());assert.equal(h.calls.length,0);});
test('interactive login fails closed if discovery unavailable',async()=>{const h=harness({probeDiscovery:{issuer:'https://evil.invalid/'}});await rejected(h.client.start('/',undefined,{interactiveLogin:true}));assert.equal(h.store.size,0);assert.throws(h.url);});
test('interactive and max_age cannot be combined',async()=>{const h=harness();await rejected(h.client.start('/',undefined,{interactiveLogin:true,maxAgeSeconds:1}));assert.equal(h.store.size,0);});
test('invalid interactive flag rejected',async()=>{const h=harness();await rejected(h.client.start('/',undefined,{interactiveLogin:false}));assert.equal(h.store.size,0);});

function applicationHarness(clientId='vps-control-center-web', submit=true){
 const config=validate({...base,clientId});const store=new Map(),posts=[],navigations=[],requests=[];
 const browser={storage:{getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)},crypto:webcrypto,currentUrl:()=>base.appOrigin+'/login',replaceUrl:()=>{},navigate:url=>navigations.push(url),now:()=>now,fetch:async(url,init)=>{requests.push({url,init});return Response.json({issuer:config.authority,authorization_endpoint:config.authority+'connect/authorize',token_endpoint:config.authority+'connect/token'});}};
 if(submit)browser.submitApplicationPassword=(url,fields)=>posts.push({url,fields});
 return {client:new AuthGateOidcClient(config,browser),store,posts,navigations,requests,browser};
}
const manual={loginHint:'test@example.invalid',applicationPassword:{email:'test@example.invalid',password:'synthetic-secret',totp:'123456'}};
test('application password POST keeps S256, state, nonce and secrets out of URL/storage',async()=>{
 const h=applicationHarness();await h.client.start('/',undefined,manual);assert.equal(h.posts.length,1);assert.equal(h.navigations.length,0);assert.equal(h.requests.length,1);
 const {url,fields}=h.posts[0];assert.equal(url,base.authority+'oidc/session/application-login');assert.equal(fields.password,'synthetic-secret');assert.equal(fields.totp,'123456');
 const inner=new URL(fields.returnUrl,base.authority),tx=JSON.parse([...h.store.values()][0]);assert.equal(inner.pathname,'/connect/authorize');assert.equal(inner.searchParams.get('prompt'),'none');assert.equal(inner.searchParams.get('max_age'),'60');assert.equal(inner.searchParams.get('state'),tx.state);assert.equal(inner.searchParams.get('nonce'),tx.nonce);assert.equal(inner.searchParams.get('code_challenge'),createHash('sha256').update(tx.verifier).digest('base64url'));assert.equal(inner.searchParams.get('code_challenge_method'),'S256');assert.equal(inner.searchParams.get('login_hint'),manual.loginHint);
 for(const value of [url,fields.returnUrl,...h.store.values(),h.requests[0].url]){assert.ok(!value.includes('synthetic-secret'));assert.ok(!value.includes('123456'));}
});
for(const [name,opts,client,submit] of [['wrong client',manual,'other-web',true],['no adapter',manual,'vps-control-center-web',false],['interactive conflict',{...manual,interactiveLogin:true},'vps-control-center-web',true],['max_age conflict',{...manual,maxAgeSeconds:1},'vps-control-center-web',true],['hint mismatch',{...manual,loginHint:'other@example.invalid'},'vps-control-center-web',true],['empty password',{...manual,applicationPassword:{...manual.applicationPassword,password:''}},'vps-control-center-web',true],['invalid TOTP',{...manual,applicationPassword:{...manual.applicationPassword,totp:'notnumeric'}},'vps-control-center-web',true]])test('application password rejects '+name,async()=>{const h=applicationHarness(client,submit);await assert.rejects(h.client.start('/',undefined,opts));assert.equal(h.store.size,0);assert.equal(h.posts.length,0);assert.equal(h.navigations.length,0);assert.equal(h.requests.length,0);});
test('form submission failure clears transaction without falling back to SSO',async()=>{const h=applicationHarness();h.browser.submitApplicationPassword=()=>{throw Error('blocked');};await assert.rejects(h.client.start('/',undefined,manual));assert.equal(h.store.size,0);assert.equal(h.navigations.length,0);});
