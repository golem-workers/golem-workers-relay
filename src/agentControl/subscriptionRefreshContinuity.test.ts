import {expect, it, vi} from "vitest";
import {refreshedPoolCredential} from "./subscriptionRefreshContinuity.js";
const old={type:"oauth" as const,provider:"openai" as const,accountId:"A",access:"t",expires:1,refresh:""};
const next={...old,access:"t2",expires:2};
const receipt={cause:"refresh_token" as const,profileId:"p",accountId:"A",previousVersion:2,nextVersion:3};
it("marks only the adjacent, identity-checked, backend-issued refresh",()=>{
 const mark=vi.fn((_p: typeof old,n: typeof old)=>n);
 refreshedPoolCredential(old,next,"p",2,3,receipt,mark);
 expect(mark).toHaveBeenCalledExactlyOnceWith(old,next);
 mark.mockClear();
 for(const r of [undefined,{...receipt,profileId:"q"},{...receipt,previousVersion:1},{...receipt,accountId:"B"}])
   refreshedPoolCredential(old,next,"p",2,3,r,mark);
 expect(mark).not.toHaveBeenCalled();
});
