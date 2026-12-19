"""Offline folder and ZIP checks for a built pavua HTML viewer.

Run with Python Playwright and a local Chrome or Edge installation:
    python scripts/project-smoke.py dist/pavua-verify.html --channel chrome
"""

from argparse import ArgumentParser
from base64 import b64decode
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile

from playwright.sync_api import sync_playwright


def report(page):
    with page.expect_download() as download:
        page.locator('#download').click()
    raw = download.value.path().read_bytes()
    for private in (b'private-directory', b'private-wrapper', b'private-extra', b'private-zip',
                    b'private-file', b'private-content'):
        assert private not in raw, f'Candidate data leaked into report: {private!r}'
    return json.loads(raw)


def project(page, **expected):
    page.locator('#projectSummary').wait_for()
    assert page.locator('#projectResults').is_visible()
    assert page.locator('#projectSummary').inner_text().strip()
    result = report(page)
    counts = result['projectComparison']['counts']
    for key in ('matched', 'different', 'missing', 'extra', 'deleted', 'unexpected', 'unverified'):
        assert counts[key] == expected.get(key, 0), (key, counts, expected)
    assert result['state'] == 'local'   # A comparison must not change the history verdict.


def run(page, html, folder):
    requests, errors = [], []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.on('request', lambda request: requests.append(request.url)
            if request.url.startswith(('http:', 'https:')) else None)
    page.context.set_offline(True)
    page.set_default_timeout(15000)
    page.goto(html.as_uri())
    page.locator('#demo').click()
    page.locator('#verdict[data-state=local]').wait_for()
    demo = b64decode(page.locator('#demoData').evaluate('t => t.content.textContent.trim()'))
    rows = json.loads(demo)['publication']['rows']
    endpoint = next(r['disclosure'] for r in reversed(rows)
                    if r.get('disclosure', {}).get('path') == 'sky.js')
    sky = b64decode(endpoint['snapshot'], validate=True)
    assert sky
    original = report(page)
    assert original['projectFiles'] == 'unchecked'

    root = folder / 'private-directory'
    root.mkdir()
    (root / 'sky.js').write_bytes(sky)
    page.locator('#projectFolder').set_input_files(root)
    project(page, matched=1)

    # A failed attempt must not leave a successful comparison in the downloadable report.
    page.locator('#projectZip').set_input_files({
        'name': 'broken.zip', 'mimeType': 'application/zip', 'buffer': b'not a ZIP'})
    page.locator('#projectStatus[data-kind=error]').wait_for()
    assert page.locator('#projectResults').is_hidden()
    assert report(page) == original

    archive = folder / 'private-zip.zip'
    with ZipFile(archive, 'w', compression=ZIP_DEFLATED) as zipped:
        zipped.writestr('private-wrapper/sky.js', sky)
    page.locator('#projectZip').set_input_files(archive)
    project(page, matched=1)

    page.locator('#candidate').set_input_files({
        'name': 'private-file.js', 'mimeType': 'text/plain', 'buffer': sky})
    page.locator('#match[data-kind=good]').wait_for()
    assert page.locator('#projectResults').is_hidden()
    single = report(page)
    assert not single.get('projectComparison')
    assert single['comparisons'] == [{'path': 'sky.js', 'matches': True}]

    altered = folder / 'private-zip-other.zip'
    with ZipFile(altered, 'w') as zipped:
        zipped.writestr('sky.js', sky + b' ')
        zipped.writestr('private-extra.txt', b'private-content')
    page.locator('#projectZip').set_input_files(altered)
    project(page, different=1, extra=1)

    page.locator('#clear').click()
    assert page.locator('#download').is_disabled()
    assert page.locator('#projectResults').is_hidden()
    page.locator('#share').set_input_files({
        'name': 'example.pavua-share', 'mimeType': 'application/json', 'buffer': demo})
    page.locator('#verdict[data-state=local]').wait_for()
    assert page.locator('#projectResults').is_hidden()
    assert report(page) == original

    missing = folder / 'private-directory-other'
    missing.mkdir()
    (missing / 'private-extra.txt').write_bytes(b'private-content')
    page.locator('#projectFolder').set_input_files(missing)
    project(page, missing=1, extra=1)
    assert not errors and not requests, (errors, requests)


if __name__ == '__main__':
    if not __debug__:
        raise SystemExit('Run with Python assertions enabled.')
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('html', type=Path)
    parser.add_argument('--channel', choices=('chrome', 'msedge'), default='chrome')
    args = parser.parse_args()
    with TemporaryDirectory() as tmp, sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel=args.channel)
        try:
            run(browser.new_page(service_workers='block'), args.html.resolve(strict=True), Path(tmp))
        finally:
            browser.close()
    print(f'{args.channel}: offline folder, ZIP, report privacy and reset checks passed.')
