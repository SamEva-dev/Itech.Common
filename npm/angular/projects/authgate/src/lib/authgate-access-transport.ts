import { AuthGateConfigurationError, AuthGateErrorCode, AuthGateSessionState } from './authgate-contracts';
import { ValidatedAuthGateConfig } from './authgate-config';
import { AuthGateAccessRequest } from './authgate-access-core';
import { isAuthGateBearerToken, resolveAuthGateApiUrl } from './authgate-http-core';

export interface AuthGateAccessTransportOptions {
  readonly bootstrapUrl: string;
  readonly contextUrl?: string;
}
interface SessionCredential {
  getAccessToken(): string | null;
  invalidateIfCurrent(token: string): boolean;
  state?(): AuthGateSessionState;
}
/** Dedicated no-redirect transport, independent of application HttpClient interceptors. */
export class AuthGateAccessTransport {
  readonly #bootstrap: string;
  readonly #context?: string;
  readonly #renewalEnabled: boolean;
  constructor(config: ValidatedAuthGateConfig, options: AuthGateAccessTransportOptions,
    private readonly session: SessionCredential, private readonly fetcher: typeof fetch) {
    const validate = (raw: string): string => {
      const target = resolveAuthGateApiUrl(raw, config.appOrigin + '/', config);
      if (!target || new URL(target).search || raw.includes('?')) throw new AuthGateConfigurationError(AuthGateErrorCode.ConfigurationInvalid);
      return target;
    };
    this.#renewalEnabled=config.sessionValidation !== 'platform' && config.scope.split(' ').includes('offline_access');
    this.#bootstrap=validate(options.bootstrapUrl);
    this.#context=options.contextUrl === undefined ? undefined : validate(options.contextUrl);
  }
  async load(request: AuthGateAccessRequest): Promise<unknown> {
    const generation=this.session.state?.();
    const target=request.workspaceId===null ? this.#bootstrap : this.#context;
    if (!target || request.signal.aborted) throw new Error(AuthGateErrorCode.AccessUnavailable);
    // Only the two authorization-discovery endpoints may be retried, with the
    // original workspace and idempotency key. Never replay a business mutation.
    const idempotencyKey=request.workspaceId===null ? undefined : crypto.randomUUID();
    const abort=new AbortController();
    const cancel=()=>abort.abort();
    request.signal.addEventListener('abort',cancel,{once:true});
    if(request.signal.aborted) cancel();
    const timer=setTimeout(cancel,10000);
    const rotated=Symbol('rotated');
    try {
      for(let attempt=0;attempt<2;attempt++) {
        const token=this.session.getAccessToken();
        if (!token || !isAuthGateBearerToken(token) || abort.signal.aborted ||
            (attempt>0 && this.session.state?.()!==generation)) throw new Error(AuthGateErrorCode.AccessUnavailable);
        const check=()=>{
          if(abort.signal.aborted) throw new Error(AuthGateErrorCode.AccessUnavailable);
          const current=this.session.getAccessToken();
          if(current===token) return;
          if(attempt===0 && this.#renewalEnabled && current && generation?.status==='authenticated' &&
              this.session.state?.()===generation && generation.identity.subject===request.subject) throw rotated;
          throw new Error(AuthGateErrorCode.AccessUnavailable);
        };
        try {
          const response=await this.fetcher(target,{
            method:request.workspaceId===null?'GET':'POST',
            headers:{Authorization:`Bearer ${token}`,Accept:'application/json',...(idempotencyKey===undefined?{}:{'Content-Type':'application/json','Idempotency-Key':idempotencyKey})},
            ...(request.workspaceId===null?{}:{body:JSON.stringify({workspaceId:request.workspaceId})}),
            signal:abort.signal,redirect:'error',credentials:'omit',cache:'no-store',referrerPolicy:'no-referrer',
          });
          try { check(); } catch(error) {void response.body?.cancel().catch(()=>undefined);throw error;}
          if (response.status===401) { try {this.session.invalidateIfCurrent(token);} catch {/* memory already cleared */} }
          if (!response.ok || response.redirected || !response.body || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type')??'')) {
            void response.body?.cancel().catch(()=>undefined); throw new Error(AuthGateErrorCode.AccessUnavailable);
          }
          const reader=response.body.getReader(); const decoder=new TextDecoder('utf-8',{fatal:true});
          let text='',size=0;
          try {
            while(true) {
              const {done,value}=await reader.read();
              if(done) break;
              size+=value.byteLength;
              if(size>1024*1024) {void reader.cancel().catch(()=>undefined); throw new Error(AuthGateErrorCode.AccessUnavailable);}
              text+=decoder.decode(value,{stream:true});
            }
            check();
            return JSON.parse(text+decoder.decode()) as unknown;
          } finally {void reader.cancel().catch(()=>undefined);reader.releaseLock();}
        } catch(error) { if(error!==rotated) throw error; }
      }
      throw new Error(AuthGateErrorCode.AccessUnavailable);
    } catch {throw new Error(AuthGateErrorCode.AccessUnavailable);}
    finally {clearTimeout(timer);request.signal.removeEventListener('abort',cancel);}
  }
}
