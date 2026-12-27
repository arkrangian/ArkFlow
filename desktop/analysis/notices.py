"""AUD-01 · 다운로드 없이 고정 아카이브의 원문을 읽어 정보 화면용 파일을 만든다."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path[:0] = [str(HERE), str(ROOT / 'desktop/packaging'), str(ROOT / 'server/tools')]
import analysis_audit
import build_pack
import pack

OUT = ROOT / 'client/public'
RECEIPT = pack.EVIDENCE / 'web-notices.json'
MS_URL = 'https://learn.microsoft.com/en-us/cpp/windows/redistributing-visual-cpp-files'
# NuGet 빌드 구성에 대응하는 원본 패키지 해시. 공급물 변경 시 자동 갱신하지 않는다.
HOST = [
    ('Microsoft.Web.WebView2', '1.0.4370.26', '1c0dacac84b70109b3fd42f90c53a0ba942abc3a87590d7a4e0ccd86e4a06cf4',
     ('LICENSE.txt', 'NOTICE.txt')),
    ('Microsoft.WindowsDesktop.App.Runtime.win-x64', '10.0.15', 'a036c174bac57a716e21dedccf96459804e4d8d8c31a08e3a8de649bf7684497',
     ('LICENSE',)),
    ('Microsoft.NETCore.App.Runtime.win-x64', '10.0.15', '7423f58917342b9e4bf276fb164d5726d2c90fe2fe989c552b9e39056256a035',
     ('LICENSE.TXT', 'THIRD-PARTY-NOTICES.TXT')),
]


def sha(b):
    return hashlib.sha256(b).hexdigest()


def section(label, item):
    return [f"━━ {label} {item['version']} ━━", item['url'], "SHA-256 " + item['sha256']]


def original(path, data):
    if not data or b'\0' in data:
        raise ValueError('고지 원문 확인 필요 ' + path)
    return [f"── {path} · SHA-256 {sha(data)}", data.decode('utf8')]


def server():
    manifest = json.loads((ROOT / 'server/components.lock.json').read_bytes())
    lines = ['로컬 서버 · CPython, SQLite 및 Python 패키지']
    cache = ROOT / 'sandbox/m1a/cache'
    for item in [manifest['python'], manifest['sqlite'], *manifest['wheels']]:
        if 'file' in item:
            path = cache / 'wheels' / item['file']
            name = item['name']
            item['url'] = f"https://pypi.org/project/{name}/{item['version']}/"
        else:
            path = cache / item['url'].split('/')[-1]
            name = 'SQLite' if item is manifest['sqlite'] else 'CPython'
        pack.check(pack.digest(path) == item['sha256'], path.name)
        lines.extend([*section(name, item), item['license']])
        with ZipFile(path) as z:
            if name == 'SQLite':
                pack.check(sha(z.read('sqlite3.dll')) == item['dll_sha256'], 'SQLite')
                lines.append(item['notice'])
            else:
                for path in item['notices']:
                    lines.extend(original(path, z.read(path)))
                if name == 'CPython':
                    lines.extend(f"{member} · SHA-256 {sha(z.read(member))}" for member in z.namelist()
                                 if member.lower().startswith('vcruntime') and member.endswith('.dll'))
    return lines


def analysis():
    analysis_audit.verify_pack(analysis_audit.PACK)
    ledger = json.loads(analysis_audit.AUDIT.read_bytes())
    lines = ['분석 환경 · 공급물별 고지', '환경 SHA-256 ' + ledger['environment_sha256'],
             'REVIEW · 원본 대조 결과와 별도로 재배포 조건의 최종 확인은 배포자에게 있습니다.']
    for review in ledger['reviews']:
        lines.extend([review['topic'] + ' · ' + review['status'], review['summary'],
                      *review['sources']])
        lines.extend(f"{path} · SHA-256 {digest}" for path, digest in sorted(review['evidence'].items()))
    for file, item in sorted(ledger['sources'].items()):
        lines.extend([*section(item['name'], item), item['license']])
        entries = set(item['notices'])
        for path, data in build_pack.contents(analysis_audit.PACK / file, {}):
            if path in entries:
                pack.check(sha(data) == ledger['notices'][path], path)
                entries.remove(path)
                lines.extend(original(path, data))
        pack.check(not entries, '분석팩 원문 누락')
    return lines


def desktop():
    packages = Path(os.environ.get('NUGET_PACKAGES', Path.home() / '.nuget/packages'))
    lines = ['데스크톱 호스트 · .NET Runtime, WebView2, Velopack',
             'Microsoft Visual C++ Runtime · 별도 재배포 조건 (REVIEW)',
             '런타임 파일은 ArkFlow의 Apache License 2.0 적용 대상에서 제외됩니다.',
             '내장 Python, 분석팩, .NET 공급 경로별 재배포 권한과 고지 조건을 확인하세요.', MS_URL]
    for name, version, expected, members in HOST:
        key = name.lower()
        path = packages / key / version / f'{key}.{version}.nupkg'
        pack.check(pack.digest(path) == expected, name)
        lines.extend(section(name, dict(version=version, sha256=expected,
                                        url=f'https://www.nuget.org/packages/{name}/{version}')))
        with ZipFile(path) as z:
            for member in members:
                lines.extend(original(member, z.read(member)))
            for m in z.namelist():
                if m.lower().endswith('/vcruntime140_cor3.dll'):
                    lines.append(f"{m} · SHA-256 {sha(z.read(m))}")
    pack.package('Velopack')
    lines.extend(section('Velopack · MIT', dict(pack.SDK, version=pack.VERSION)))
    lines.extend(original('Velopack/LICENSE', pack.acquire(pack.NOTICE).read_bytes()))
    with ZipFile(pack.package('vpk')) as z:
        lines.extend(original('vendor/THIRD_PARTY_NOTICES.md', z.read('vendor/THIRD_PARTY_NOTICES.md')))
    return lines


def assets():
    files = {name + '.txt': (ROOT / name).read_bytes() for name in ['LICENSE', 'NOTICE']}
    pack.check(sha(files['LICENSE.txt']) == 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30',
               'Apache License 2.0 원문')
    for name, render in [('SERVER', server), ('ANALYSIS', analysis), ('DESKTOP', desktop)]:
        files[name + '-NOTICES.txt'] = ('\n'.join(render()) + '\n').encode('utf8')
    return files


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    files = assets()
    report = {'version': pack.PRODUCT_VERSION, 'files': {n: sha(data) for n, data in files.items()}}
    if not args.check:
        OUT.mkdir(exist_ok=True)
        for name, data in files.items():
            (OUT / name).write_bytes(data)
        RECEIPT.write_bytes(build_pack.serialized(report))
    pack.check(json.loads(RECEIPT.read_bytes()) == report, '웹 고지 원장')
    for name, data in files.items():
        pack.check((OUT / name).read_bytes() == data, name)
    print('AUD-01', len(files), 'files', sum(map(len, files.values())), 'bytes')


if __name__ == '__main__':
    main()
