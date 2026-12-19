"""Cross-reader regression check using an existing synthetic dual-witness fixture.

Install Node.js and Python Playwright. The program reads a .pavua-share and
independently supplied JSON pins. No API credentials or live providers are used.
Pass --chrome with the path to Chrome or Edge and --dist with the readers folder.
"""

from argparse import ArgumentParser
from base64 import b64decode
from pathlib import Path
from shutil import which
from tempfile import TemporaryDirectory
import json
import os
import subprocess

from playwright.sync_api import sync_playwright


parser = ArgumentParser(description=__doc__)
parser.add_argument('share', type=Path)
parser.add_argument('pins', type=Path)
parser.add_argument('--dist', type=Path, default=Path(__file__).resolve().parents[1] / 'dist')
parser.add_argument('--chrome', type=Path)
args = parser.parse_args()
if not __debug__:
    raise SystemExit('Run smoke checks with Python assertions enabled.')
share = args.share.resolve(strict=True)
directory = args.dist.resolve(strict=True)
node = which('node')
if not node:
    raise SystemExit('Install Node.js to test the portable CLI.')
reader = (directory / 'pavua-verify.cjs').resolve(strict=True)
values = json.loads(args.pins.read_bytes())
options = {'key': '--key', 'receipt': '--receipt', 'manifest': '--manifest',
           'ownerId': '--owner-id', 'repoId': '--repo-id'}
expected = {k: str(values[k]) for k in options}
wrong = {k: str(int(v)+1) if k.endswith('Id') else ('1' if v[0] == '0' else '0') + v[1:]
         for k, v in expected.items()}
doc = json.loads(share.read_bytes())
proof = doc['publication']
assert len(doc['checkpoints']) >= 2
assert proof.get('notes')
assert any('disclosure' not in row for row in proof['rows'])
assert all('tsa' in point['proof'] and 'github' in point['proof'] for point in doc['checkpoints'])


def cli(options, code, state):
    cmd = [node, str(reader), '--json', '--require-verified', *options, str(share)]
    env = dict(os.environ, NODE_OPTIONS='', GH_TOKEN='', GITHUB_TOKEN='', HTTPS_PROXY='http://127.0.0.1:1',
               HTTP_PROXY='http://127.0.0.1:1', ALL_PROXY='http://127.0.0.1:1')
    result = subprocess.run(cmd, capture_output=True, env=env, timeout=90, shell=False)
    assert result.returncode == code
    report = json.loads(result.stdout)
    assert report['state'] == state
    return report


valid = cli([], 0, 'verified')
base_report = valid['verificationReport']
assert base_report['format'] == 'pavua-verification-report-v1'
assert base_report['status'] == 'verified'
assert base_report['projectFiles'] == 'unchecked'
assert base_report['comparisons'] == []
assert base_report['matched'] == []
assert 'snapshot' not in base_report and 'publication' not in base_report
assert valid['supplied'] == []
assert valid['fullName'] == doc['manifest']['repository']['fullName']
assert not any(r['label'] == 'Optional checks' for r in valid['rows'])
assert valid['through'] == proof['through']
assert valid['github'] == valid['freeTSA'] == len(doc['checkpoints'])
for field, option in options.items():
    assert cli([option, expected[field]], 0, 'verified')['supplied'] == [field]
    cli([option, wrong[field]], 1, 'error')
all_inputs = [arg for k, opt in options.items() for arg in (opt, expected[k])]
with_inputs = cli(all_inputs, 0, 'verified')
assert set(with_inputs['supplied']) == set(expected)
assert set(with_inputs['verificationReport']['matched']) == set(expected)
final = next(f for f in valid['files'] if f['status'] == 'verified')
snapshot = b64decode(proof['rows'][final['seq']-proof['first']]['disclosure']['snapshot'])
comparison_reports = {}
with TemporaryDirectory() as folder:
    candidate = Path(folder) / 'recipient & comparison (1).txt'
    for data, code, state, files in [(snapshot, 0, 'verified', 'matched'),
                                     (snapshot+b'extra', 1, 'error', 'mismatch')]:
        candidate.write_bytes(data)
        result = cli(['--file', final['path'], str(candidate)], code, state)
        comparison = result['verificationReport']
        assert comparison['projectFiles'] == files
        assert comparison['comparisons'] == [{'path': final['path'], 'matches': not code}]
        assert candidate.name not in json.dumps(comparison)
        comparison_reports[files] = comparison
print('Node CLI passed file-only verification, individual expected-value checks and final file comparisons.')


def download_report(page):
    with page.expect_download() as download:
        page.locator('#download').press('Enter')
    assert download.value.suggested_filename == 'pavua-verification.json'
    return json.loads(download.value.path().read_bytes())


def browser_test(chrome, width, scheme):
    page = chrome.new_page(viewport={'width': width, 'height': 840}, color_scheme=scheme)
    faults, requests = [], []
    page.on('pageerror', lambda error: faults.append(str(error)))
    page.on('request', lambda request: requests.append(request.url)
            if request.url.startswith(('http:', 'https:')) else None)
    page.context.set_offline(True)
    page.goto((directory/'pavua-verify.html').as_uri())
    page.locator('#share').set_input_files(share)
    page.locator('#verdict[data-state=verified]').wait_for()
    assert page.locator('#pins').get_attribute('open') is None
    assert 'embedded' in page.locator('#basis').inner_text()
    assert valid['fullName'] in page.locator('#origin').inner_text()
    assert str(proof['through']) in page.locator('#through').inner_text().replace(',', '')
    assert page.evaluate('document.body.scrollWidth <= window.innerWidth')
    assert download_report(page) == base_report
    page.locator('#revisions').press('Enter')
    page.locator('#leftRevision').press('Home')
    page.locator('#rightRevision').press('End')
    page.locator('#diff .parallel').first.wait_for()
    revisions = [r for r in proof['rows'] if 'disclosure' in r]
    assert page.locator('#leftSeq').inner_text() == '#'+str(revisions[0]['seq'])
    assert page.locator('#rightSeq').inner_text() == '#'+str(revisions[-1]['seq'])
    assert page.evaluate('document.body.scrollWidth <= window.innerWidth')
    if revisions[0]['disclosure']['snapshot'] != revisions[-1]['disclosure']['snapshot']:
        assert 'differ' in page.locator('#diffSummary').inner_text() or page.locator('#diff .add,#diff .remove').count()
    page.locator('#leftRevision').press('End')
    page.locator('#diff .plain').first.wait_for()
    assert 'match' in page.locator('#diffSummary').inner_text()
    page.locator('#revisions').press('Space')
    assert not page.locator('#pair').is_visible()
    assert not page.locator('#diff').text_content()
    page.locator('#milestones summary').click()
    page.locator('#events button').first.click()
    first = json.loads(doc['checkpoints'][0]['doc'])['seq']
    assert page.locator('#position').inner_text().startswith('#'+str(first)+' ')
    page.locator('#jump').select_option(index=1)
    page.locator('#noteArea article').first.wait_for()
    page.locator('#filter').select_option('opened')
    page.locator('#play').click()
    page.wait_for_timeout(100)
    page.locator('#play').click()
    assert page.locator('#play').inner_text() == 'Play'
    page.locator('#filter').select_option('all')
    page.locator('#slider').press('Home')
    page.locator('#slider').press('End')
    assert page.locator('#position').inner_text().startswith('#'+str(proof['through'])+' ')
    assert valid['files'][int(page.locator('#target').input_value())] == final
    for data, state, files in [(snapshot, 'good', 'matched'), (snapshot+b'extra', 'error', 'mismatch')]:
        page.locator('#candidate').set_input_files({
            'name': 'test.txt', 'mimeType': 'text/plain', 'buffer': data})
        page.locator('#match[data-kind='+state+']').wait_for()
        assert download_report(page) == comparison_reports[files]
    for field, value in expected.items():
        page.locator('#pins summary').click()
        page.locator('#'+field).fill(value)
        assert not page.locator('#result').is_visible()
        page.locator('#again').click()
        page.locator('#verdict[data-state=verified]').wait_for()
        assert 'matched 1 expected value' in page.locator('#basis').inner_text()
        page.locator('#pins summary').click()
        page.locator('#'+field).fill(wrong[field])
        page.locator('#again').click()
        page.locator('#status[data-kind=error]').wait_for()
        assert page.locator('#download').is_disabled()
        assert not page.locator('#result').is_visible()
        assert not page.locator('#origin').text_content()
        page.locator('#resetPins').click()
        page.locator('#verdict[data-state=verified]').wait_for()
        assert 'embedded' in page.locator('#basis').inner_text()
    page.locator('#pins summary').click()
    for field, value in expected.items():
        page.locator('#'+field).fill(value)
    page.locator('#again').click()
    page.locator('#verdict[data-state=verified]').wait_for()
    assert 'matched 5 expected values' in page.locator('#basis').inner_text()
    assert download_report(page) == with_inputs['verificationReport']
    page.locator('#clear').click()
    page.locator('#share').set_input_files(share)
    page.locator('#verdict[data-state=verified]').wait_for()
    assert 'embedded' in page.locator('#basis').inner_text()
    page.locator('#clear').click()
    alternate = json.loads(share.read_bytes())
    alternate['publication']['notes'][0]['note'] += 'x'
    altered = json.dumps(alternate, ensure_ascii=False, separators=(',', ':')).encode()
    page.locator('#share').set_input_files({
        'name': 'tampered.pavua-share', 'mimeType': 'application/json', 'buffer': altered})
    page.locator('#status[data-kind=error]').wait_for()
    assert page.locator('#download').is_disabled()
    assert not page.locator('#result').is_visible()
    assert not requests and not faults
    page.close()
    print('Browser reader passed offline at', width, 'pixels in', scheme, 'mode.')


with sync_playwright() as playwright:
    opts = {'executable_path': str(args.chrome.resolve(strict=True))} if args.chrome else {}
    chrome = playwright.chromium.launch(**opts)
    try:
        browser_test(chrome, 1260, 'light')
        browser_test(chrome, 370, 'dark')
    finally:
        chrome.close()
