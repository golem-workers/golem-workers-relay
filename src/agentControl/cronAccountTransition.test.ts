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
