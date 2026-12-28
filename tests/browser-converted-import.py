"""Offline conversion regression using a real browser worker and mocked binary Tauri IPC."""
import argparse
import base64
import json
import os
from pathlib import Path
import struct
import zlib

from playwright.sync_api import sync_playwright

from browser_test_support import close_test_browser

PLY = b"""ply
format ascii 1.0
element vertex 4
property float x
property float y
property float z
property uchar red
property uchar green
property uchar blue
element face 1
property list uchar int vertex_indices
end_header
0 0 0 255 0 0
2 0 0 0 255 0
2 3 0 0 0 255
0 3 0 255 255 255
4 0 1 2 3
"""

FBX = b"""; FBX 7.4.0 project file
FBXHeaderExtension:  {
    FBXVersion: 7400
}
Objects:  {
    Geometry: 1, "Geometry::Triangle", "Mesh" {
        Vertices: *9 {
            a: 0,0,0,2,0,0,0,3,0
        }
        PolygonVertexIndex: *3 {
            a: 0,1,-3
        }
    }
    Model: 2, "Model::Triangle", "Mesh" {
        Version: 232
    }
}
Connections:  {
    C: "OO",1,2
    C: "OO",2,0
}
""".replace(b'    ', b'\t')

DAE = b"""<?xml version="1.0"?>
<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">
<asset><unit name="cm" meter="0.01"/><up_axis>Y_UP</up_axis></asset>
<library_images><image id="ignored"><init_from>https://example.invalid/texture.jpg</init_from></image></library_images>
<library_effects><effect id="effect"><profile_COMMON><technique sid="common"><lambert><diffuse>
<texture texture="ignored" texcoord="UVMap"/></diffuse></lambert></technique></profile_COMMON></effect></library_effects>
<library_geometries><geometry id="g"><mesh>
<source id="src"><float_array id="positions" count="9">0 0 0 200 0 0 0 300 0</float_array>
<technique_common><accessor source="#positions" count="3" stride="3">
<param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/>
</accessor></technique_common></source>
<vertices id="verts"><input semantic="POSITION" source="#src"/></vertices>
<triangles count="1"><input semantic="VERTEX" source="#verts" offset="0"/><p>0 1 2</p></triangles>
</mesh></geometry></library_geometries>
<library_visual_scenes><visual_scene id="s">
<node id="A"><translate>100 0 0</translate><instance_geometry url="#g"/></node>
<node id="B"><scale>-1 1 1</scale><instance_geometry url="#g"/></node>
</visual_scene></library_visual_scenes><scene><instance_visual_scene url="#s"/></scene></COLLADA>
"""


def binary_ply(order):
    name = b'binary_little_endian' if order == '<' else b'binary_big_endian'
    data = PLY.split(b'end_header')[0].replace(b'ascii', name) + b'end_header\n'
    for row in [(0, 0, 0, 255, 0, 0), (2, 0, 0, 0, 255, 0), (2, 3, 0, 0, 0, 255), (0, 3, 0, 255, 255, 255)]:
        data += struct.pack(order + '3f3B', *row)
    return data + struct.pack(order + 'B4i', 4, 0, 1, 2, 3)


def binary_fbx(version):
    data = bytearray(b'Kaydara FBX Binary  \x00\x1a\x00' + struct.pack('<I', version))
    sizes = '<QQQ' if version >= 7500 else '<III'
    terminator = bytes(struct.calcsize(sizes) + 1)

    def node(name, args=(), children=()):
        pos = len(data)
        data.extend(terminator)
        data.extend(name.encode())
        start = len(data)
        for val in args:
            if isinstance(val, int):
                data.extend(b'L' + struct.pack('<q', val))
            elif isinstance(val, str):
                data.extend(b'S' + struct.pack('<I', len(val)) + val.encode())
            else:
                fmt, values = val
                raw = zlib.compress(struct.pack('<' + fmt * len(values), *values))
                data.extend(fmt.encode() + struct.pack('<III', len(values), 1, len(raw)) + raw)
        length = len(data) - start
        for child in children:
            node(*child)
        if children:
            data.extend(terminator)
        struct.pack_into(sizes + 'B', data, pos, len(data), len(args), length, len(name))

    node('Objects', (), [
        ('Geometry', (1, 'Triangle', 'Mesh'), [
            ('Vertices', [('d', [0, 0, 0, 2, 0, 0, 0, 3, 0])]),
            ('PolygonVertexIndex', [('i', [0, 1, -3])]),
        ]),
        ('Model', (2, 'Triangle', 'Mesh'), [('Version', (232,))]),
    ])
    node('Connections', (), [('C', ('OO', 1, 2)), ('C', ('OO', 2, 0))])
    return bytes(data) + terminator + bytes(176)


CONVERT = """async ({source, format, mode}) => {
  const api = await import('/src/bridge.ts');
  const read = Uint8Array.from(atob(source), c => c.charCodeAt(0)).buffer;
  const path = '/fixtures/example.' + format;
  const request = crypto.randomUUID();
  const calls = [];
  let payload, authorization;
  window.__TAURI_INTERNALS__ = {invoke: async (name, args, options) => {
    calls.push(name);
    if (name === 'read_static_import') {
      authorization = args.accessRequestId;
      if (args.forExport !== (mode === 'export')) throw Error('forExport');
      if (mode === 'cancel') setTimeout(() => api.cancelViewerPreparation(request), 0);
      return read;
    }
    if (name === 'store_static_import') {
      if (authorization !== options.headers['x-trivor-import']) throw Error('ticket');
      if (!(args instanceof ArrayBuffer)) throw Error('raw upload');
      payload = Array.from(new Uint8Array(args));
    }
  }};
  try {
    if (mode === 'export') await api.exportModelDialog('out.glb', path);
    else if (mode === 'sequential') {
      await api.prepareViewerModel(path, request);
      await api.loadModel(path, request, true);
    }
    else await Promise.all([api.prepareViewerModel(path, request), api.loadModel(path, request)]);
    return {calls, payload};
  } catch (error) { return {calls, error: String(error.message || error)}; }
}"""


def run(page):
    def convert(data, fmt, mode='prepare'):
        return page.evaluate(CONVERT, {'format': fmt, 'source': base64.b64encode(data).decode(), 'mode': mode})

    shifted = DAE.replace(b'count="9">', b'count="11">42 81 ').replace(b'stride="3"', b'offset="2" stride="3"')
    wrapped = FBX.replace(b'\t', b'    ').replace(b'0,1,-3', b'0,1,\n            -3')
    for data, fmt in [(PLY, 'PLY'), (binary_ply('<'), 'ply'), (binary_ply('>'), 'ply'),
                      (FBX, 'fbx'), (wrapped, 'fbx'), (binary_fbx(7400), 'FBX'), (binary_fbx(7500), 'fbx'),
                      (DAE, 'dae'), (shifted, 'dae')]:
        result = convert(data, fmt)
        assert result['calls'] == ['read_static_import', 'store_static_import', 'prepare_viewer_model', 'load_model'], (fmt, result)
        payload = bytes(result['payload'])
        meshes, vertices = struct.unpack_from('<II', payload)
        assert meshes == (2 if fmt == 'dae' else 1) and vertices == (6 if fmt.lower() == 'ply' else 3)
        assert struct.unpack_from('<3f', payload, 8) == (1 if fmt == 'dae' else 0, 0, 0)
        assert struct.unpack_from('<3f', payload, 20) == (0, 0, 1)
        assert struct.unpack_from('<3f', payload, 36) == (3 if fmt == 'dae' else 2, 0, 0)
        if fmt.lower() == 'ply':
            assert payload[32:36] == bytes([255, 0, 0, 255])
        if fmt == 'dae':
            assert struct.unpack_from('<3f', payload, 108) == (0, 0, 1)
            assert struct.unpack_from('<3f', payload, 152) == (-2, 0, 0)
        print('PASS', fmt, len(data), 'bytes', meshes, 'meshes', vertices, 'vertices in first mesh', flush=True)

    z_up = convert(DAE.replace(b'Y_UP', b'\n  Z_UP  \n'), 'dae')
    payload = bytes(z_up['payload'])
    assert abs(struct.unpack_from('<f', payload, 24)[0] - 1) < 1e-6  # world normal points up
    assert abs(struct.unpack_from('<f', payload, 72)[0] + 3) < 1e-6  # third vertex Y becomes -Z
    print('PASS COLLADA padded Z_UP, meter scaling and transformed normals', flush=True)

    rgba = PLY.split(b'property uchar red')[0] + b"""property ushort diffuse_red
property uchar diffuse_green
property float diffuse_blue
property uchar alpha
element face 1
property list uchar int vertex_indices
end_header
0 0 0 32768 128 0.5 137
1 0 0 65535 128 1 0
1 1 0 0 255 0 255
0 1 0 0 0 0 255
4 0 1 2 3
"""
    payload = bytes(convert(rgba, 'ply')['payload'])
    assert payload[32:36] == bytes([55, 55, 55, 137])
    assert payload[60:64] == bytes([255, 55, 255, 0])
    print('PASS PLY mixed RGB types, diffuse channel aliases and alpha', flush=True)

    for data, fmt, code in [
        (PLY.replace(b'element face 1', b'element face 2'), 'ply', 'INVALID'),
        (PLY.replace(b'4 0 1 2 3', b'5 0 1 2 3 0'), 'ply', 'INVALID'),
        (PLY.replace(b'4 0 1 2 3', b'3 0 1 999'), 'ply', 'INVALID'),
        (PLY.replace(b'element vertex 4', b'element vertex 99999999'), 'ply', 'LIMIT'),
        (PLY.replace(b'element vertex 4', b'element vertex 1500000'), 'ply', 'INVALID'),
        (binary_ply('>')[:-3], 'ply', 'INVALID'),
        (PLY.split(b'element face')[0] + b'end_header\n', 'ply', 'INVALID'),
        (DAE.replace(b'<asset>', b'<!DOCTYPE foo><asset>'), 'dae', 'INVALID'),
        (DAE.replace(b'stride="3"', b'stride="100000000"'), 'dae', 'LIMIT'),
        (DAE.replace(b'stride="3"', b'stride="300000000e-8"'), 'dae', 'INVALID'),
        (DAE.replace(b'<p>', b'<vcount>300000000</vcount><p>'), 'dae', 'INVALID'),
        (DAE.replace(b'<p>0', b'<p>9007199254740992'), 'dae', 'INVALID'),
        (DAE.replace(b'count="3" stride', b'count="2" stride'), 'dae', 'INVALID'),
        (DAE.replace(b'stride="3"', b'offset="1" stride="3"'), 'dae', 'INVALID'),
        (DAE.replace(b'count="9"', b'count="10"'), 'dae', 'INVALID'),
        (DAE.replace(b'Y_UP', b'Y_DOWN'), 'dae', 'INVALID'),
        (DAE.replace(b'source="#verts"', b'source="#missing"'), 'dae', 'INVALID'),
        (DAE.replace(b'200 0 0', b'200mm 0 0'), 'dae', 'INVALID'),
        (DAE.replace(b'url="#g"', b'url="file:///Users/private"'), 'dae', 'INVALID'),
        (FBX.replace(b'"Geometry::Triangle", "Mesh"', b'"Geometry::Triangle", "NurbsCurve"'), 'fbx', 'INVALID'),
        (FBX.replace(b'0,1,-3', b'0,1,2'), 'fbx', 'INVALID'),
        (FBX.replace(b'0,1,-3', b'0,1,-4294967299'), 'fbx', 'INVALID'),
        (binary_fbx(7500).replace(b'd\x09\0\0\0', b'd\x01\0\0\0'), 'fbx', 'LIMIT'),
    ]:
        result = convert(data, fmt)
        assert result.get('error') == 'STATIC_IMPORT_' + code and result['calls'] == ['read_static_import'], (fmt, result)
    print('PASS invalid, unsupported, incomplete and oversized inputs', flush=True)
    assert convert(b'', 'ply')['calls'] == ['read_static_import', 'prepare_viewer_model', 'load_model']
    assert convert(PLY, 'ply', 'sequential')['calls'] == ['read_static_import', 'store_static_import', 'prepare_viewer_model', 'load_model']
    assert convert(PLY, 'ply', 'export')['calls'] == ['read_static_import', 'store_static_import', 'export_model_dialog']
    cancelled = convert(PLY, 'ply', 'cancel')
    assert cancelled.get('error') == 'MODEL_PREPARATION_CANCELLED' and 'store_static_import' not in cancelled['calls'], cancelled
    print('PASS cache hit, export cache rebuild, cancellation and request deduplication', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    base = os.environ.get('TRIVOR_TEST_URL', 'http://127.0.0.1:1420').rstrip('/')
    with sync_playwright() as p:
        executable = os.environ.get('TRIVOR_CHROME')
        if not executable and Path('/Applications/Google Chrome.app').exists():
            executable = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
        browser = p.chromium.launch(headless=True, executable_path=executable)
        try:
            page = browser.new_page()
            external, errors = [], []
            page.on('pageerror', lambda e: errors.append(str(e)))
            page.context.route('**/*', lambda r: r.continue_() if r.request.url.startswith(base + '/')
                               else (external.append(r.request.url), r.abort()))
            page.route(base + '/import-test', lambda r: r.fulfill(content_type='text/html', body='<title>Import</title>'))
            page.goto(base + '/import-test', wait_until='networkidle')
            run(page)
            assert not external and not errors, (external, errors)
            if args.output:
                args.output.mkdir(parents=True, exist_ok=True)
                (args.output / 'result.json').write_text(json.dumps({'external': external, 'errors': errors, 'status': 'passed'}))
        finally:
            close_test_browser(p, browser)


if __name__ == '__main__':
    main()
