"""Build real compressed geometry with the offline Three.js encoder."""
import json
from pathlib import Path
import struct
import subprocess

ROOT = Path(__file__).resolve().parents[1]

DRACO = r"""
import fs from 'node:fs'; import vm from 'node:vm'; import { createRequire } from 'node:module';
const module={exports:{}};
const source='./node_modules/three/examples/jsm/libs/draco/gltf/draco_encoder.js';
vm.runInNewContext(fs.readFileSync(source,'utf8'),{module,exports:module.exports,require:createRequire(import.meta.url),process,console,setTimeout,clearTimeout,Buffer,__dirname:new URL('./node_modules/three/examples/jsm/libs/draco/gltf/',import.meta.url).pathname});
// Emscripten's legacy module is thenable: wrap it to avoid Promise assimilation.
const {draco}=await new Promise(resolve=>module.exports({onModuleLoaded:d=>resolve({draco:d})}));
const mesh=new draco.Mesh(), builder=new draco.MeshBuilder(), encoder=new draco.Encoder();
const positions=new Float32Array([-1,-.6,-.4,1,-.6,-.4,1,.6,-.4,-1,.6,-.4,-1,-.6,.4,1,-.6,.4,1,.6,.4,-1,.6,.4]);
const indices=new Uint32Array([0,2,1,0,3,2,4,5,6,4,6,7,0,1,5,0,5,4,3,7,6,3,6,2,0,4,7,0,7,3,1,2,6,1,6,5]);
const position=builder.AddFloatAttributeToMesh(mesh,draco.POSITION,8,3,positions);
builder.AddFacesToMesh(mesh,12,indices);encoder.SetAttributeQuantization(draco.POSITION,14);encoder.SetSpeedOptions(5,5);
const out=new draco.DracoInt8Array(), len=encoder.EncodeMeshToDracoBuffer(mesh,out);
if(len<=0)throw Error('Draco encoding failed');
const data=Buffer.alloc(len);for(let i=0;i<len;i++)data[i]=out.GetValue(i);
fs.writeFileSync(process.argv[2],data); console.log(position);
for(const x of [out,encoder,builder,mesh])draco.destroy(x);
"""


def unpack_glb(payload):
    length = struct.unpack_from("<I", payload, 12)[0]
    doc = json.loads(payload[20:20 + length])
    binary = payload[28 + length:] if len(payload) > 20 + length else b""
    return doc, binary


def pack_glb(doc, binary=b""):
    encoded = json.dumps(doc, separators=(",", ":")).encode()
    encoded += b" " * (-len(encoded) % 4)
    binary += b"\0" * (-len(binary) % 4)
    body = struct.pack("<II", len(encoded), 0x4E4F534A) + encoded
    if binary:
        body += struct.pack("<II", len(binary), 0x004E4942) + binary
    return struct.pack("<III", 0x46546C67, 2, 12 + len(body)) + body


def draco_cube(destination, cube):
    doc, _ = unpack_glb(cube)
    draco_bin = destination / "draco.bin"
    encoded = subprocess.run(["node", "--input-type=module", "-", str(draco_bin)], input=DRACO,
                             cwd=ROOT, text=True, capture_output=True, check=True, timeout=30)
    draco_position = int(encoded.stdout.strip())
    draco_doc = json.loads(json.dumps(doc))
    draco_data = draco_bin.read_bytes()
    draco_doc["buffers"] = [{"byteLength": len(draco_data)}]
    draco_doc["bufferViews"] = [{"buffer": 0, "byteLength": len(draco_data)}]
    for accessor in draco_doc["accessors"]:
        accessor.pop("bufferView", None)
    draco_doc["extensionsUsed"] = draco_doc["extensionsRequired"] = ["KHR_draco_mesh_compression"]
    draco_doc["meshes"][0]["primitives"][0]["extensions"] = {"KHR_draco_mesh_compression": {"bufferView": 0, "attributes": {"POSITION": draco_position}}}
    return pack_glb(draco_doc, draco_data)
