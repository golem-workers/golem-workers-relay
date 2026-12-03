import { describe, it, expect } from "vitest";
import { replacementCronEdits as edits } from "./cronAccountTransition.js";
const active = {id:"daily",profile:"A",model:"openai/m",enabled:true,revision:"1"};
const disabled = {...active,id:"manual",enabled:false};
const unrelated = {...active,id:"other",profile:"C"};
describe("explicit subscription replacement",()=>{
  it("only adopts enabled jobs on the approved source",()=>{
    const inventory=[active,disabled,unrelated];
    expect(edits("A","B",inventory,inventory)).toEqual([{id:"daily",expectedRevision:"1",model:"openai/m",profile:"B"}]);
  });
  it("never undoes intervening operator changes",()=>{
    expect(()=>edits("A","B",[active],[{...active,enabled:false,revision:"2"}])).toThrow();
  });
  it("rejects incomplete or ambiguous inventory",()=>{
    expect(()=>edits("A","B",[active],[])).toThrow();
    expect(()=>edits("A","B",[active],[active,active])).toThrow();
  });
});

import { applyReplacementCronEdits as apply } from "./cronAccountTransition.js";
it("issues model-only adoption with actual Gateway CAS and no enable, schedule or prompt write", async()=>{
 const job={...active,model:"openai/m@A"};
 const calls:unknown[]=[];
 expect(await apply("A","B",[job,disabled],[job,disabled],(m,p)=>{calls.push([m,p]);return Promise.resolve();})).toEqual(["daily"]);
 expect(calls).toEqual([["cron.update",{id:"daily",expectedConfigRevision:"1",patch:{payload:{kind:"agentTurn",model:"openai/m@B"}}}]]);
});
it("does not retry or continue on a scheduler conflict", async()=>{
 let calls=0;
 const jobs=[active,{...active,id:"second"}];
 await expect(apply("A","B",jobs,jobs,()=>{calls++;return Promise.reject(Error("CAS"));})).rejects.toThrow("CAS");
 expect(calls).toBe(1);
});
