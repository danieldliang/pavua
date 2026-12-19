"""Exercise the actual offline HTML reader against the common conformance suite."""
from argparse import ArgumentParser
from pathlib import Path
from hashlib import sha256
from shutil import which
import json
import os
import re
import subprocess
from playwright.sync_api import sync_playwright

args = ArgumentParser(description=__doc__)
args.add_argument('--chrome', type=Path)
args.add_argument('--vectors', type=Path, default=Path('vectors'))
args.add_argument('--dist', type=Path, default=Path('dist'))
args.add_argument('--fixture', type=Path)
opts = args.parse_args()
if not __debug__:
    raise SystemExit('Enable Python assertions.')
dist = opts.dist.resolve(strict=True)
node = which('node')
if not node:
    raise SystemExit('Install Node.js to test the portable CLI.')
reader = (dist/'pavua-verify.cjs').resolve(strict=True)
vectors = opts.vectors.resolve(strict=True)
corpus = json.loads((vectors/'manifest.json').read_bytes())


def in_folder(folder, name):
    assert re.fullmatch(r'[a-z0-9-]+\.(?:pavua-share|txt)', name)
    file = (folder/name).resolve(strict=True)
    assert file.parent == folder and file.name == name
    return file


def cli(file, case, options=(), mismatch=False):
    cmd = [node, str(reader), '--json', '--require-verified', *options, str(file)]
    env = dict(os.environ, NODE_OPTIONS='', GH_TOKEN='', GITHUB_TOKEN='')
    proc = subprocess.run(cmd, shell=False, capture_output=True, timeout=60, env=env)
    result = json.loads(proc.stdout)
    if case['status'] == 'invalid' or mismatch:
        assert proc.returncode == 1 and result['state'] == 'error'
    else:
        assert proc.returncode == (0 if case['status'] == 'verified' else 2)
    return result.get('verificationReport')


cases = [(in_folder(vectors, c['file']), c) for c in corpus['cases']]
if opts.fixture:
    cases.append((in_folder(opts.fixture.resolve(strict=True), 'test.pavua-share'), {'status':'verified'}))

with sync_playwright() as playwright:
    kw = {'executable_path':str(opts.chrome.resolve(strict=True))} if opts.chrome else {}
    browser = playwright.chromium.launch(**kw)
    ctx = browser.new_context(accept_downloads=True,offline=True)
    page = ctx.new_page()
    page.set_default_timeout(15000)
    hits, faults = [], []
    page.on('request',lambda r:hits.append(r.url) if r.url.startswith(('https:','http:')) else None)
    page.on('pageerror',lambda e:faults.append(str(e)))
    for file,case in cases:
        assert case['status'] in ('verified','partial','unverified','conflict','invalid')
        expected_report = cli(file, case)
        page.goto((dist/'Pavua-Verify.html').as_uri())
        page.locator('#share').set_input_files(file)
        if case['status']=='invalid':
            page.locator('#status[data-kind=error]').wait_for()
            assert not page.locator('#result').is_visible()
            continue
        state='local' if case['status']=='unverified' else case['status']
        page.locator('#verdict[data-state='+state+']').wait_for()
        with page.expect_download() as d:
            page.locator('#download').click()
        result=json.loads(d.value.path().read_bytes())
        assert result['status']==case['status'] and result['shareSha256']==sha256(file.read_bytes()).hexdigest()
        assert result == expected_report, file.name
        if file.name==corpus['comparison']['share']:
            page.locator('#revisions').click()
            page.locator('#pair').wait_for()
            assert not page.locator('#result b').filter(has_text='this').count()
            for sample,expected in [('match','matched'),('mismatch','mismatch')]:
                candidate = in_folder(vectors, corpus['comparison'][sample])
                page.locator('#candidate').set_input_files(candidate)
                css='good' if sample=='match' else 'error'
                page.locator('#match[data-kind='+css+']').wait_for()
                with page.expect_download() as comparison:
                    page.locator('#download').click()
                report=json.loads(comparison.value.path().read_bytes())
                assert report['projectFiles']==expected
                assert report['comparisons']==[{'path':corpus['comparison']['path'],'matches':sample=='match'}]
                options = ['--file', corpus['comparison']['path'], str(candidate)]
                assert report == cli(file, case, options, mismatch=sample=='mismatch')
    assert not hits and not faults, (hits,faults)
    browser.close()
print('PASS',len(cases),'browser cases with zero HTTP requests, report equivalence and final file checks.')
