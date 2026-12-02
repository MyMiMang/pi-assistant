import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { compactionThresholds,channelCapacity } from "../src/pi-adapter/channel-capabilities.ts";
import { roomTidyUsage } from "../src/rooms/after-delivery.ts";
test("单聊准入与群聊共享容量/阈值，显式测试覆盖保留",()=>{
 const old=process.env.PIA_TIDY_MIN_TOKENS;
 try{
  for(const override of [undefined,"1234"]){
   if(override===undefined)delete process.env.PIA_TIDY_MIN_TOKENS;else process.env.PIA_TIDY_MIN_TOKENS=override;
   for(const [provider,api] of [["ordinary","openai-completions"],["codex","codex-app-server"],["native","native-acp-native"]]){
    const model={provider,api,id:"fixture",contextWindow:128000,maxTokens:4096} as Model<string>;
    const limits=compactionThresholds(model);
    const session={model,messages:[]} as unknown as AgentSession;
    assert.equal(limits.tokenBudget,channelCapacity(model).tokenBudget);
    assert.equal(roomTidyUsage(session,9000,()=>7000)?.threshold,limits.tidyThreshold);
    if(provider!=="native"&&override)assert.equal(limits.tidyThreshold,1234);
    if(provider==="native")assert.equal(limits.tidyThreshold,Infinity);
   }
  }
 }finally{if(old===undefined)delete process.env.PIA_TIDY_MIN_TOKENS;else process.env.PIA_TIDY_MIN_TOKENS=old;}
});
