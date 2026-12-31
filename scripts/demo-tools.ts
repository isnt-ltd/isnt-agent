import { createLocalTools, createSyntheticToolCalls, createTesseractAdapter } from '@isnt/tools';
const tools=createLocalTools({ocrAdapter:createTesseractAdapter()});
try {
  const calls=createSyntheticToolCalls();
  for(const [name,call] of Object.entries(calls)) {
    const result=await tools.execute(call,{privacy:{allowLocalProcessing:true,dataClass:'synthetic'}});
    if(result.status!=='ok')throw new Error(`${name}: ${result.error.code}`);
    console.log(JSON.stringify({fixture:name,result:result.data},null,2));
  }
} finally {tools.close();}
