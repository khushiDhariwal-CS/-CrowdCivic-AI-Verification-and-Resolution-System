import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Exercise real NextRequest parsing, server-auth and quota helpers with synthetic data.
// All database operations, token verification, video decoding and provider calls are mocked;
// the serialized transaction fixture applies a whole transaction or none of its writes.
const fixture = vi.hoisted(() => {
  type Data = Record<string, any>;
  const documents = new Map<string, Data>();
  const commits: string[][] = [];
  let serial = Promise.resolve();
  let counter = 0;
  let failFinal = false;
  const snapshot = (path: string) => ({ exists: documents.has(path), data: () => structuredClone(documents.get(path)) });
  const ref = (path: string) => ({ path, id:path.split('/').at(-1), get: async () => snapshot(path) });
  const db = {
    collection: (name: string) => ({ doc: (id?: string) => ref(`${name}/${id || `generated-${++counter}`}`) }),
    runTransaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
      const prev = serial;
      let release!: () => void;
      serial = new Promise<void>(resolve => { release = resolve; });
      await prev;
      try {
        const writes: {path: string; value: Data; merge: boolean}[] = [];
        const tx = {
          get: async (doc: {path:string}) => snapshot(doc.path),
          create: (doc: {path:string}, value: Data) => {
            if (documents.has(doc.path)) throw new Error('existing document');
            writes.push({path: doc.path, value, merge:false});
          },
          update: (doc: {path:string}, value: Data) => {
            if (!documents.has(doc.path)) throw new Error('missing document');
            writes.push({path:doc.path,value,merge:true});
          },
          set: (doc: {path:string}, value: Data) => writes.push({path:doc.path,value,merge:false}),
        };
        const result = await callback(tx);
        if (failFinal && writes.some(write => write.path.startsWith('resolutionVerifications/'))) throw new Error('synthetic final transaction failure');
        for (const {path,value,merge} of writes) documents.set(path, structuredClone(merge ? {...documents.get(path),...value}:value));
        commits.push(writes.map(write=>write.path));
        return result;
      } finally { release(); }
    }),
  };
  const verify = vi.fn(async (header: string|null) => {
    let uid = header?.startsWith('Bearer ') ? header.slice(7) : '';
    if (!uid || uid === 'invalid') return {verified:false,decoded:null};
    if(uid === 'unavailable') return {verified:false,decoded:null,unavailable:true};
    return {verified:true,decoded:{uid,email:`${uid}@example.test`,auth_time: Math.floor(Date.now()/1000)}};
  });
  const save = vi.fn(async (..._args:any[])=>{});
  const file = vi.fn((_path:string,_opts?:unknown)=>({save,getMetadata:vi.fn(async()=>[{}]),download:vi.fn(async()=>[Buffer.from('synthetic')])}));
  const geofence = vi.fn((input:any)=>({passed:input.authorityLat!==null && input.authorityLon!==null && input.authorityLat===input.complaintLat && input.authorityLon===input.complaintLon}));
  const extract = vi.fn(async (..._args:any[]) => ({ok:true,framesBase64:['synthetic1','synthetic2','synthetic3'],durationSeconds:30}));
  const image = vi.fn(async (_value:unknown)=>({bytes:Buffer.from('synthetic original image'),mime:'image/jpeg'}));
  const execute = vi.fn(async (input:any)=> {
    const gate1 = input.authorityLocation.latitude!==null && input.authorityLocation.latitude===input.complaintLocation.latitude;
    const gate2 = gate1 && input.framesDerivedFromVideo === true && input.videoDurationSeconds===30 && input.keyframesBase64.length>=3 && !!input.originalImageBase64;
    return {
      finalOutcome:gate2?'Verified':'Rejected',
      gates:{gate1_geofence:{passed:gate1,distanceMeters:gate1?0:500},gate2_timestamp:{passed:gate2,potentiallyTamperedEvidence:!gate2},gate3_gemini_keyframe:{passed:gate2,frame_confidence:gate2?.95:0,location_match_confidence:gate2?.95:0}},
      failureGate:gate2?null:(gate1?'Gate 2':'Gate 1'),summary:gate2?'Synthetic verified':'Synthetic manual review',
    };
  });
  return {documents,commits,db,verify,save,file,geofence,extract,image,execute,setFailFinal:(value:boolean)=>{failFinal=value;}};
});

vi.mock('../lib/firebase-admin',()=>({getAdminDb:()=>fixture.db,verifyBearerIdToken:fixture.verify,getAdminStorage:()=>({file:fixture.file})}));
vi.mock('../lib/rve',()=>({runGate1Geofence:fixture.geofence,executeRVE:fixture.execute,extractKeyframesFromVideoBuffer:fixture.extract}));
vi.mock('../lib/server-evidence',()=>({validateEvidenceImage:fixture.image}));
import { PUT, POST } from '../app/api/verify-resolution/route';

const issueId='synthetic-ticket';
const issuePath=`issues/${issueId}`;
const gps={latitude:28.5,longitude:77.5,accuracy:5,address:'Synthetic address'};
const doc=(path:string)=>fixture.documents.get(path);
const entries=(prefix:string)=>[...fixture.documents.entries()].filter(([key])=>key.startsWith(prefix+'/'));
const patch=(path:string,value:Record<string,unknown>)=>fixture.documents.set(path,{...doc(path),...value});
function request(method:'PUT'|'POST', uid:string|null, body:unknown, contentType='application/json') {
  const headers: Record<string,string>={ 'content-type':contentType };
  if (uid) headers.authorization=`Bearer ${uid}`;
  return new NextRequest('http://localhost/api/verify-resolution',{method,headers,body: typeof body==='string'?body:JSON.stringify(body)});
}
function multipart(uid:string,meta:Record<string,unknown>,fileType='video/webm') {
  const form=new FormData();
  form.append('metadata',JSON.stringify(meta));
  form.append('video',new File([Buffer.concat([Buffer.from([0x1a,0x45,0xdf,0xa3]),Buffer.from('synthetic media bytes - not a real video')])],'test.webm',{type:fileType}));
  return new NextRequest('http://localhost/api/verify-resolution',{method:'POST',headers:{authorization:`Bearer ${uid}`},body:form});
}
async function begin(authorityLocation=gps) {
  const response=await PUT(request('PUT','assigned',{issueId,authorityLocation}));
  expect(response.status).toBe(200);
  const {attemptId,captureTimestamp}=await response.json();
  expect(captureTimestamp).toBeTruthy();
  patch(`resolutionAttempts/${attemptId}`,{startedAt:new Date(Date.now()-31_000).toISOString()});
  return attemptId as string;
}
beforeEach(()=>{
  fixture.documents.clear(); fixture.commits.length=0; fixture.setFailFinal(false); vi.clearAllMocks();
  for (const [uid,role] of [['assigned','authority'],['other','authority'],['citizen','citizen'],['admin','admin']]) fixture.documents.set(`users/${uid}`,{role});
  fixture.documents.set(issuePath,{status:'In Progress',assignedAuthorityUid:'assigned',userId:'citizen',ticketId:'TEST-001',title:'Synthetic pothole',category:'Roads',description:'Synthetic complaint',location:gps,imageUrl:'data:image/jpeg;base64,c3ludGhldGlj',statusHistory:[]});
});

describe('server-authoritative resolution route (synthetic transactions)',()=>{
  it('rejects missing and invalid sessions even with spoofed identity before DB writes',async()=>{
    for(const uid of [null,'invalid']) {
      expect((await PUT(request('PUT',uid,{issueId,authorityUid:'assigned',actorRole:'authority'}))).status).toBe(401);
      expect((await POST(request('POST',uid,{issueId,attemptId:'fake',authorityUid:'assigned'}))).status).toBe(401);
    }
    expect(fixture.db.runTransaction).not.toHaveBeenCalled();
    expect(fixture.execute).not.toHaveBeenCalled();
  });
  it('fails closed when auth service is unavailable',async()=>{
    expect((await PUT(request('PUT','unavailable',{issueId}))).status).toBe(503);
    expect(fixture.db.runTransaction).not.toHaveBeenCalled();
  });
  it('rejects citizen and admin roles and another authority assigned to a different case',async()=>{
    for(const uid of ['citizen','admin','other']) expect((await PUT(request('PUT',uid,{issueId,authorityLocation:gps,authorityUid:'assigned'}))).status).toBe(403);
    expect(entries('resolutionAttempts')).toHaveLength(0);
    const attemptId=await begin();
    for(const uid of ['citizen','admin','other']) expect((await POST(request('POST',uid,{issueId,attemptId,authorityUid:'assigned'}))).status).toBe(403);
    expect(doc(`resolutionAttempts/${attemptId}`)?.state).toBe('recording');
  });
  it('rejects malformed JSON, invalid IDs and non-JSON request content',async()=>{
    expect((await PUT(request('PUT','assigned','{invalid'))).status).toBe(400);
    expect((await PUT(request('PUT','assigned',{issueId:'../victim'}))).status).toBe(400);
    expect((await POST(request('POST','assigned',{issueId,attemptId:'bad/id'}))).status).toBe(400);
    expect((await POST(request('POST','assigned','bad','text/plain'))).status).toBe(415);
    expect((await POST(request('POST','assigned',{issueId,attemptId:'valid',padding:'x'.repeat(70_000)}))).status).toBe(413);
    expect(entries('resolutionAttempts')).toHaveLength(0);
  });
  it('does not open a recording for submitted, resolved, manual-review or duplicate cases',async()=>{
    for (const state of [{status:'Submitted'},{status:'Resolved'},{status:'In Progress',manualReviewQueue:true},{status:'In Progress',manualReviewQueue:false,isDuplicate:true}]) {
      patch(issuePath,state);
      expect((await PUT(request('PUT','assigned',{issueId,authorityLocation:gps}))).status).toBe(409);
    }
    expect(entries('resolutionAttempts')).toHaveLength(0);
  });
  it('creates only a server-issued attempt and ignores client start timestamp and actor fields',async()=>{
    const response=await PUT(request('PUT','assigned',{issueId,authorityLocation:gps,authorityUid:'other',startedAt:'1999-01-01'}));
    const {attemptId,captureTimestamp}=await response.json();
    expect(response.status).toBe(200);
    expect(doc(`resolutionAttempts/${attemptId}`)).toMatchObject({authorityUid:'assigned',issueId,startedAt:captureTimestamp,state:'recording',authorityLocation:gps});
    expect(captureTimestamp).not.toBe('1999-01-01');
    expect(doc(issuePath)?.activeRveAttemptId).toBe(attemptId);
  });
  it('rejects non-existent, superseded, stale and foreign-owner attempts',async()=>{
    expect((await POST(request('POST','assigned',{issueId,attemptId:'不存在'}))).status).toBe(400);
    expect((await POST(request('POST','assigned',{issueId,attemptId:'missing'}))).status).toBe(409);
    const old=await begin(); const current=await begin();
    expect((await POST(request('POST','assigned',{issueId,attemptId:old}))).status).toBe(409);
    patch(`resolutionAttempts/${current}`,{startedAt:new Date(Date.now()-6*60_000).toISOString()});
    expect((await POST(request('POST','assigned',{issueId,attemptId:current}))).status).toBe(409);
    patch(`resolutionAttempts/${current}`,{startedAt:new Date(Date.now()-31_000).toISOString(),authorityUid:'other'});
    expect((await POST(request('POST','assigned',{issueId,attemptId:current}))).status).toBe(409);
    expect(fixture.execute).not.toHaveBeenCalled();
  });
  it('never accepts caller-supplied frames, fake evidence URLs or spoofed GPS; rejection is an atomic manual-review decision',async()=>{
    const attemptId=await begin({...gps,latitude:0});
    const response=await POST(request('POST','assigned',{issueId,attemptId,authorityUid:'other',authorityLocation:gps,complaintLocation:{latitude:0,longitude:77.5},keyframesBase64:['fake','fake','fake'],framesDerivedFromVideo:true,videoDurationSeconds:30,originalImageBase64:'synthetic',videoStoragePath:'https://example.test/secret'}));
    expect(response.status).toBe(200);
    const result=await response.json();
    expect(result).toMatchObject({statusUpdated:'Rejected',persistedVia:'server'});
    expect(result.persistencePayloads).toBeUndefined();
    expect(fixture.execute).toHaveBeenCalledWith(expect.objectContaining({authorityLocation:expect.objectContaining({latitude:0}),complaintLocation:expect.objectContaining({latitude:gps.latitude}),keyframesBase64:[],framesDerivedFromVideo:false}));
    expect(fixture.extract).not.toHaveBeenCalled(); expect(fixture.file).not.toHaveBeenCalled();
    expect(doc(issuePath)).toMatchObject({status:'Rejected',manualReviewQueue:true,manualQueueItemId:attemptId,activeRveAttemptId:null});
    expect(doc(`resolutionAttempts/${attemptId}`)?.state).toBe('completed');
    expect(doc(`manualVerificationQueue/${attemptId}`)).toMatchObject({authorityUid:'assigned',reviewStatus:'Pending Review'});
    expect(entries('auditLogs')[0][1]).toMatchObject({actorId:'assigned',action:'RVE_REJECTED'});
    expect(entries('notifications')).toHaveLength(2);
    expect(fixture.commits.at(-1)).toEqual(expect.arrayContaining([issuePath,`resolutionAttempts/${attemptId}`,`resolutionVerifications/${attemptId}`,`manualVerificationQueue/${attemptId}`,entries('auditLogs')[0][0],...entries('notifications').map(([key])=>key)]));
  });
  it('accepts server-owned video upload and mocked extracted frames only; persists a verified decision atomically',async()=>{
    const attemptId=await begin();
    const result=await POST(multipart('assigned',{issueId,attemptId,keyframesBase64:['caller-fake'],authorityUid:'other'}));
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({statusUpdated:'Resolved',persistedVia:'server'});
    expect(fixture.save).toHaveBeenCalledTimes(1);
    expect(fixture.save).toHaveBeenCalledWith(expect.any(Buffer),expect.objectContaining({preconditionOpts:{ifGenerationMatch:0}}));
    expect(fixture.execute).toHaveBeenCalledWith(expect.objectContaining({keyframesBase64:['synthetic1','synthetic2','synthetic3'],framesDerivedFromVideo:true,videoDurationSeconds:30}));
    expect(doc(issuePath)).toMatchObject({status:'Resolved',manualReviewQueue:false,manualQueueItemId:null,resolvedBy:'assigned@example.test'});
    expect(doc(`resolutionVerifications/${attemptId}`)).toMatchObject({authorityUid:'assigned',videoHash:expect.stringMatching(/^[a-f0-9]{64}$/),originalHash:expect.stringMatching(/^[a-f0-9]{64}$/)});
    expect(entries('manualVerificationQueue')).toHaveLength(0);
    expect(entries('notifications')).toHaveLength(2);
    expect(fixture.commits.at(-1)).toEqual(expect.arrayContaining([issuePath,`resolutionAttempts/${attemptId}`,`resolutionVerifications/${attemptId}`,entries('auditLogs')[0][0],...entries('notifications').map(([key])=>key)]));
  });
  it('preserves submitted evidence for failed geofence without invoking FFmpeg or Gate 3',async()=>{
    const attemptId=await begin({...gps,latitude:0});
    expect((await POST(multipart('assigned',{issueId,attemptId}))).status).toBe(200);
    expect(fixture.save).toHaveBeenCalledTimes(1);
    expect(fixture.extract).not.toHaveBeenCalled();
    expect(fixture.execute).toHaveBeenCalledWith(expect.objectContaining({keyframesBase64:[],authorityLocation:expect.objectContaining({latitude:0})}));
    expect(doc(`manualVerificationQueue/${attemptId}`)).toMatchObject({videoStoragePath:expect.stringMatching(/^resolutions\/synthetic-ticket\/resolution_assigned_/)});
    expect(doc(issuePath)?.status).toBe('Rejected');
  });
  it('does not verify from unknown GPS accuracy or a mismatched media type',async()=>{
    const attemptId=await begin({...gps,accuracy:500});
    expect((await POST(multipart('assigned',{issueId,attemptId},'video/mp4'))).status).toBe(200);
    expect(fixture.save).not.toHaveBeenCalled();
    expect(fixture.execute).toHaveBeenCalledWith(expect.objectContaining({authorityLocation:expect.objectContaining({latitude:null,longitude:null}),framesDerivedFromVideo:false}));
    expect(doc(issuePath)?.status).toBe('Rejected');
  });
  it('never marks resolved when video storage fails',async()=>{
    const attemptId=await begin(); fixture.save.mockRejectedValueOnce(new Error('synthetic missing storage credentials'));
    const response=await POST(multipart('assigned',{issueId,attemptId}));
    expect(response.status).toBe(200);
    expect(doc(issuePath)?.status).toBe('Rejected');
    expect(fixture.execute).toHaveBeenCalledWith(expect.objectContaining({framesDerivedFromVideo:false}));
  });
  it('rejects replay and concurrent claims, so inference is not repeated',async()=>{
    const attemptId=await begin();
    const responses=await Promise.all([POST(request('POST','assigned',{issueId,attemptId})),POST(request('POST','assigned',{issueId,attemptId}))]);
    expect(responses.map(response=>response.status).sort()).toEqual([200,409]);
    expect(fixture.execute).toHaveBeenCalledTimes(1);
    expect((await POST(request('POST','assigned',{issueId,attemptId}))).status).toBe(409);
    expect(entries('resolutionVerifications')).toHaveLength(1);
  });
  it('fails final commit if assignment changes during inference, leaving decision and audit unwritten',async()=>{
    const attemptId=await begin();
    const original=fixture.execute.getMockImplementation()!;
    fixture.execute.mockImplementationOnce(async input=>{patch(issuePath,{assignedAuthorityUid:'other'});return original(input);});
    expect((await POST(request('POST','assigned',{issueId,attemptId}))).status).toBe(403);
    expect(doc(issuePath)?.status).toBe('In Progress');
    expect(entries('resolutionVerifications')).toHaveLength(0); expect(entries('auditLogs')).toHaveLength(0); expect(entries('notifications')).toHaveLength(0);
  });
  it('rechecks the authoritative role at commit time, rejecting a revoked role',async()=>{
    const attemptId=await begin();
    const original=fixture.execute.getMockImplementation()!;
    fixture.execute.mockImplementationOnce(async input=>{patch('users/assigned',{role:'citizen'});return original(input);});
    expect((await POST(request('POST','assigned',{issueId,attemptId}))).status).toBe(403);
    expect(doc(issuePath)?.status).toBe('In Progress');
    expect(entries('resolutionVerifications')).toHaveLength(0); expect(entries('auditLogs')).toHaveLength(0);
  });
  it('unrelated community votes cannot prevent a valid final commit',async()=>{
    const attemptId=await begin();
    const original=fixture.execute.getMockImplementation()!;
    fixture.execute.mockImplementationOnce(async input=>{patch(issuePath,{upvotes:1000,communityScore:1000});return original(input);});
    expect((await POST(multipart('assigned',{issueId,attemptId}))).status).toBe(200);
    expect(doc(issuePath)).toMatchObject({status:'Resolved',upvotes:1000,communityScore:1000});
  });
  it('simulated final transaction failure returns no success and creates none of its writes',async()=>{
    const attemptId=await begin(); fixture.setFailFinal(true);
    expect((await POST(request('POST','assigned',{issueId,attemptId}))).status).toBe(503);
    expect(doc(issuePath)?.status).toBe('In Progress');
    expect(entries('resolutionVerifications')).toHaveLength(0);expect(entries('auditLogs')).toHaveLength(0);expect(entries('notifications')).toHaveLength(0);expect(entries('manualVerificationQueue')).toHaveLength(0);
  });
});
