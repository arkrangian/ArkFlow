# ArkFlow v1.2.2 · 오프라인 분석 환경

## 공급물 확보와 조립

개발 PC에서 [고정 목록](suppliers.lock)의 파일명과 SHA-256을 대조합니다. 처음 공급물을 내려받을 때만 저장소 루트에서 `python -I -B desktop/analysis/build_pack.py --fetch`를 사용합니다. 오프라인 빌드 시에는 검증한 원본 8개를 `sandbox/m1b/analysis-pack/` 캐시에 준비하거나 `sandbox/v122/analysis-pack/`에 직접 두고 아래 명령을 실행합니다. 테스트용 서버와 분석용 Python은 독립적으로 설치합니다.

```powershell
python -I -B desktop/analysis/build_pack.py
```

- 출력은 `sandbox/v122/analysis-pack/`입니다. Windows x64 CPython 3.14.11+20261215 배포본 1개와 wheel 7개(NumPy, pandas, openpyxl, et_xmlfile, python-dateutil, six, tzdata), [SDK](arkflow.py), `manifest.json`으로 구성합니다.
- `manifest.json`의 SHA-256이 환경 식별자입니다. [서버 고정값](../../server/analysis.lock.json)과 [호스트 고정값](../src/ArkFlow.Desktop/EnvironmentPack/PackIdentity.cs)이 일치해야 합니다. 일반 빌드는 `--update`를 쓰지 않습니다. 공급물 또는 SDK를 의도적으로 변경하고 새 환경을 검토할 때만 고정값을 갱신합니다.
- v1.2.0과 v1.2.2은 같은 환경을 사용합니다. 5,690개 파일의 해시, 설치 시각과 파일 ID를 비교하여 재설치 없이 재사용했는지 확인합니다. 고지 증빙은 환경 매니페스트 바깥에서 관리합니다.

## 감사와 원문 열람

`sandbox/v122/evidence/analysis-suppliers.json`에 공급물 버전·원본 URL·고지 위치·해시와 네이티브 모듈별 근거를 기록합니다. 원문은 원본 아카이브에 보존합니다. [배포 규격 AUD-01](../../docs/04_desktop_security_and_packaging_spec.md)에 따라 기술적 문서화와 배포자의 최종 재배포 권한 검토를 따로 관리합니다.

| 항목 | 확인 근거 |
|---|---|
| 인증서 묶음 | 내장 pip의 `_vendor/vendor.txt` 및 certifi 버전, `LICENSE`와 `cacert.pem`, 공급자가 동봉한 pip wheel과의 일치 및 소스 접근 방법 |
| 수치 연산 | NumPy wheel의 `numpy.libs/` 및 `.dist-info/licenses/LICENSE.txt`. OpenBLAS, LAPACK, GCC 런타임 예외와 별도 하위 구성요소의 근거 구분 |
| 재배포 런타임 | Python과 각 wheel 안의 VC++ DLL 경로·해시와 별도 재배포 조건 |

## 설치·복구와 시험

첫 화면 표시 후 또는 분석 요청 시 `<data_root>/Analysis/environments/<environment_sha256>/`에 고정 구성요소를 전개합니다. 격리된 출력 자가진단과 SDK 이벤트 검증까지 마친 후에만 완료 표식을 확정합니다. 설치가 중단되면 다음 요청에서 소유권과 파일별 해시를 확인합니다.

일반 실행 전 경량 검사는 모든 파일의 변조를 검출하지 않습니다. 환경 손상 시 설정의 **분석 환경**에서 재설치를 요청합니다. 전체 검사와 자가진단에 성공해야 교체를 확정하며, 현재 환경이 정상일 때만 구버전 정리를 허용합니다. 분석 환경 복구 중에도 문서·등록 도구의 데이터는 유지합니다.

분석팩을 제품에 포함하는 절차는 [Desktop 인수 안내](../qa/README.md)를 따릅니다. 과거 M1-B의 `--m1b` 진단용 조립에는 합성 입력 생성기가 들어갑니다. 정식 배포 경로에는 이 시험 자료를 포함하지 않습니다.
