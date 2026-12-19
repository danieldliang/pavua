"""Assemble pavua's three unsigned artifacts and their checksum manifest."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import zipfile

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('kit', type=Path, help='independently built verifier project')
parser.add_argument('output', type=Path, help='new, empty release folder')
parser.add_argument('--readers', type=Path, default=root / 'dist')
args = parser.parse_args()
version = json.loads((root / 'package.json').read_bytes())['version']
if not re.fullmatch(r'\d+\.\d+\.\d+', version):
    raise ValueError('Expected a numeric release version')
prefix = 'pavua-' + version


def read(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError(f'Expected a regular file at {path}')
    return path.read_bytes()


def save(name, data):
    with (args.output / name).open('xb') as stream:
        stream.write(data)


def check_brand(name, data):
    # Include optimized output. Minifiers can fold v1 constants into strings.
    if bytes.fromhex('6e61696d6f76') in data.lower() or b'pavua'.capitalize() in data:
        raise ValueError(f'Previous branding found in {name}')


# Recreate the source allowlist separately to avoid including dependencies,
# logs, private fixtures or anything else from the build directory.
library = {}
with tempfile.TemporaryDirectory() as temp:
    subprocess.run(['node', root / 'scripts' / 'verifier-source.mjs'], check=True,
                   env={**os.environ, 'PAVUA_SOURCE_DIR': temp})
    for source in Path(temp).rglob('*'):
        if source.is_dir():
            continue
        name = source.relative_to(temp).as_posix()
        data = read(source)
        if data != read(args.kit / name):
            raise ValueError(f'Staged source differs in {name}')
        library[name] = data
if json.loads(library['package.json'])['version'] != version:
    raise ValueError('Library and extension versions differ')
for name in ['pavua-verifier.cjs', 'pavua-verifier.mjs', 'pavua-verify.cjs', 'pavua-verify.html']:
    data = read(args.kit / 'dist' / name)
    if data != read(args.readers / name):
        raise ValueError(f'Independent build differs for {name}')
    if name == 'pavua-verify.html':
        page = data
    else:
        library['dist/' + name] = data

vsix = root / 'pavua.vsix'
with zipfile.ZipFile(vsix) as package:
    if package.testzip() or json.loads(package.read('extension/package.json'))['version'] != version:
        raise ValueError('Invalid extension package or wrong version')
    for name in package.namelist():
        check_brand(name, package.read(name))
        if name.lower().endswith(('.exe', '.dll', '.node', '.ps1')):
            raise ValueError(f'Unexpected extension content {name}')
        if name.startswith(('extension/dist/', 'extension/media/')):
            if package.read(name) != read(root / name.removeprefix('extension/')):
                raise ValueError(f'Packaged extension differs in {name}')

args.output.mkdir(parents=True, exist_ok=True)
if any(args.output.iterdir()):
    raise ValueError('Choose an empty release folder')
save(f'pavua-{version}.vsix', read(vsix))
check_brand('viewer', page)
save(f'pavua-verify-{version}.html', page)
# Keep the optional Windows recorder separate from verifier code. Neither
# verification nor the independent verifier build requires this folder.
library['delta/pavua.cmd'] = read(root / 'companion/pavua.cmd').replace(b'\r\n', b'\n').replace(b'\n', b'\r\n')
library['delta/pavua.cjs'] = read(root / 'dist/companion.js')
for name in ['README.md', 'zed-task.json']:
    library['delta/' + name] = read(root / 'companion' / name)
for name in ['worker.js', 'diskWorker.js', 'index.html', 'control.js', 'control.css', 'pavua.svg']:
    library['delta/' + name] = read(root / 'dist' / name)
archive = args.output / (prefix + '-library.zip')
with zipfile.ZipFile(archive, 'x') as package:
    for name, data in sorted(library.items()):
        check_brand(name, data)
        entry = zipfile.ZipInfo(name)
        entry.create_system = 3
        entry.external_attr = (0o100755 if name == 'dist/pavua-verify.cjs' else 0o100644) << 16
        package.writestr(entry, data, compress_type=zipfile.ZIP_DEFLATED)
with zipfile.ZipFile(archive) as package:
    if package.testzip() or any(package.read(n) != b for n, b in library.items()):
        raise ValueError('Library archive differs from input')
files = sorted(args.output.iterdir())
if len(files) != 3:
    raise ValueError('Unexpected release contents')
manifest = ''.join(f'{hashlib.sha256(read(p)).hexdigest()}  {p.name}\n' for p in files)
save(prefix + '-SHA256SUMS.txt', manifest.encode('ascii'))
print(manifest, end='')
