import { beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { NextRequest } from 'next/server';
import {validateEvidenceImage} from '../lib/server-evidence';
const mocks=vi.hoisted(()=>({verify:vi.fn(),quota:vi.fn(),detector:vi.fn(),hash:vi.fn(),gemini:vi.fn()}));
vi.mock('../lib/firebase-admin',()=>({verifyBearerIdToken:mocks.verify,getAdminDb:()=>({collection:()=>({doc:()=>({id:'fixture-analysis',get:async()=>({exists:true,data:()=>({role:'citizen'})})})}),runTransaction:async(fn:any)=>fn({get:async()=>({exists:true,data:()=>({role:'citizen'})}),create:vi.fn()})})}));
vi.mock('../lib/server-quota',()=>({consumeRequestQuota:mocks.quota}));
vi.mock('../lib/rfdetr',()=>({runRFDETRDetection:mocks.detector,RFDETR_SUPPORTED_CLASSES:['pothole','garbage','water_logging'],RFDETR_UNSUPPORTED_CLASSES:['broken_streetlight']}));
vi.mock('../lib/duplicates',()=>({computePerceptualHash:mocks.hash}));
vi.mock('@google/genai',()=>({Type:{OBJECT:'OBJECT',BOOLEAN:'BOOLEAN',STRING:'STRING',NUMBER:'NUMBER',ARRAY:'ARRAY'},GoogleGenAI:class {models={generateContent:mocks.gemini}}}));
import {POST} from '../app/api/analyze-issue/route';
const valid={isCivicIssue:true,aiTitle:'Road surface defect',category:'Roads & Infrastructure',issueType:'Pothole',severity:'High',department:'Roads',description:'Synthetic test evidence.',publicSafetyAlert:false,estimatedResolutionTime:'48h',confidenceScore:94,keyObservations:['tester fixture']};
let image:string;
const request=(body:unknown)=>new NextRequest('http://localhost/api/analyze-issue',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer test'},body:JSON.stringify(body)});
beforeEach(async()=>{
  vi.resetAllMocks();
  vi.stubEnv('GEMINI_API_KEY','synthetic-fixture-not-a-real-key');
  image=(await sharp({create:{width:20,height:20,channels:3,background:'blue'}}).jpeg().toBuffer()).toString('base64');
  mocks.verify.mockResolvedValue({verified:true,decoded:{uid:'fixture-user',email:'fixture@example.test',auth_time:1}});
  mocks.quota.mockResolvedValue(undefined);
  mocks.detector.mockResolvedValue({ok:true,modelId:'mock',detections:[],supportedClasses:[],unsupportedClasses:[]});
  mocks.hash.mockResolvedValue('0123456789abcdef');
  mocks.gemini.mockResolvedValue({text:JSON.stringify(valid)});
});
describe('photo validation and authenticated analysis',()=>{
  it('validates actual decoded image',async()=>{expect((await validateEvidenceImage(image,'image/jpeg')).mime).toBe('image/jpeg');});
  it('rejects malformed, mismatched, oversized and unsupported photo bytes',async()=>{
    await expect(validateEvidenceImage('AAAA','image/jpeg')).rejects.toThrow();
    await expect(validateEvidenceImage(image,'image/png')).rejects.toThrow();
    await expect(validateEvidenceImage(image,'image/jpeg',10)).rejects.toThrow();
  });
  it('rejects invalid session before inference',async()=>{mocks.verify.mockResolvedValue({verified:false,decoded:null});expect((await POST(request({imageBase64:image}))).status).toBe(401);expect(mocks.detector).not.toHaveBeenCalled();});
  it('rejects bad input before inference',async()=>{expect((await POST(request({imageBase64:'AAAA'}))).status).toBe(400);expect(mocks.detector).not.toHaveBeenCalled();});
  it('does not infer default false or confidence when provider returns schema-invalid fields',async()=>{mocks.gemini.mockResolvedValue({text:JSON.stringify({...valid,isCivicIssue:'false',confidenceScore:undefined})});expect((await POST(request({imageBase64:image,mimeType:'image/jpeg'}))).status).toBe(502);});
  it('returns structured verified synthetic response without changing provider threshold',async()=>{const res=await POST(request({imageBase64:image,mimeType:'image/jpeg'}));expect(res.status).toBe(200);expect((await res.json()).analysis.confidenceScore).toBe(94);expect(mocks.detector).toHaveBeenCalledWith(image,{confidencePercent:25,timeoutMs:8000});});
});
