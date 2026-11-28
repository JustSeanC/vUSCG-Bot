#!/usr/bin/env python3
"""Build an allowlisted release from the verified, unpatched phpVMS source subset."""
import argparse
import hashlib
import shutil
import subprocess
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
INTEGRATION = REPO / 'integrations/phpvms7'
CONCURRENCY = INTEGRATION / 'pirep-concurrency'
RELEASE = 'vuscg-pirep-production-v1'
SITE_MODULE_FILES = [
    'config/vuscg_pirep_review.php',
    'config/vuscg_qualifications.php',
    'modules/VuscgCustom/Console/SyncQualifications.php',
    'modules/VuscgCustom/Http/Controllers/Api/PirepReviewController.php',
    'modules/VuscgCustom/Services/PirepDecisionGate.php',
    'modules/VuscgCustom/Services/NativeSyncDatabase.php',
    'modules/VuscgCustom/Services/QualificationNativePlan.php',
    'modules/VuscgCustom/Services/TraineeRatingPlan.php',
]
MIGRATIONS = [
    'migrations/001_cgas_tour.sql',
    'migrations/002_cgas_historical_announcements.sql',
    'migrations/003_cgas_phpvms_awards.sql',
    'migrations/mysql57/004_training_records.sql',
    'migrations/mysql57/005_training_pirep_link.sql',
    'migrations/mysql57/006_training_qualifications.sql',
    'migrations/007_training_native_ownership.sql',
    'migrations/008_training_materials_and_delivery.sql',
]


def sha(data):
    return hashlib.sha256(data).hexdigest()


def hashes(source):
    return {line.split(None, 1)[1]: line.split()[0] for line in source.read_text().splitlines()}


def copy(source, root, target):
    path = root / target
    path.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, path)


def prior_module_hashes(filename, staging_export):
    # Accept the checked-in baseline or the actual staging versions supplied in this thread.
    known = {'-'}
    path = f'integrations/phpvms7/{filename}'
    for revision in ['201ef10', 'd19306f']:
        result = subprocess.run(['git', 'show', f'{revision}:{path}'], cwd=REPO, capture_output=True)
        if result.returncode == 0:
            known.add(sha(result.stdout))
    if staging_export is not None:
        from zipfile import ZipFile
        with ZipFile(staging_export) as bundle:
            if path in bundle.namelist():
                known.add(sha(bundle.read(path)))
    return known


def build(baseline, destination, staging_export):
    baseline_hashes = hashes(CONCURRENCY / 'installed-source.sha256')
    candidate_hashes = hashes(CONCURRENCY / 'candidate-source.sha256')
    website = []
    with tempfile.TemporaryDirectory() as directory:
        source = Path(directory)
        for filename, expected in baseline_hashes.items():
            data = (baseline / filename).read_bytes()
            if sha(data) != expected:
                raise ValueError(f'Source hash mismatch for {filename}')
            copy(baseline / filename, source, filename)
        subprocess.run(['git', 'apply', str(CONCURRENCY / 'installed-source.patch')], cwd=source, check=True)
        for filename, expected in candidate_hashes.items():
            if sha((source / filename).read_bytes()) != expected:
                raise ValueError(f'Patched hash mismatch for {filename}')
            copy(source / filename, destination, 'site/' + filename)
            accepted = ','.join(sorted({expected, baseline_hashes.get(filename, '-')}))
            website.append(f'{filename}\treplace\t{accepted}\n')

    for filename in SITE_MODULE_FILES:
        copy(INTEGRATION / filename, destination, 'site/' + filename)
        known = prior_module_hashes(filename, staging_export) | {sha((INTEGRATION / filename).read_bytes())}
        mode = 'preserve' if filename == 'config/vuscg_qualifications.php' else 'replace'
        website.append(f'{filename}\t{mode}\t{",".join(sorted(known))}\n')
    (destination / 'site-files.tsv').write_text(''.join(website))

    bot = []
    for filename in ['index.js', 'rankSync.js', 'deploy-commands.js', 'flavorTexts.json', 'package.json', 'package-lock.json']:
        copy(REPO / filename, destination, 'bot/' + filename)
        bot.append(f'{filename}\treplace\n')
    for folder, pattern, mode in [('commands', '*.js', 'replace'), ('utils', '*.js', 'replace'),
                                  ('geo_bounds', '*.json', 'preserve')]:
        for source in sorted((REPO / folder).rglob(pattern)):
            filename = source.relative_to(REPO).as_posix()
            copy(source, destination, 'bot/' + filename)
            bot.append(f'{filename}\t{mode}\n')
    copy(REPO / 'config/cgasStations.js', destination, 'bot/config/cgasStations.js')
    bot.append('config/cgasStations.js\tpreserve\n')
    (destination / 'bot-files.tsv').write_text(''.join(bot))

    for filename in MIGRATIONS:
        copy(REPO / filename, destination, 'mysql/' + Path(filename).name)
    copy(INTEGRATION / 'bridge-nonces.sql', destination, 'mysql/bridge-nonces.sql')
    copy(CONCURRENCY / 'schema.sql', destination, 'mysql/pirep-concurrency.sql')
    copy(REPO / 'docs/production-cutover.md', destination, 'INSTALL.md')
    for source in sorted(Path(__file__).resolve().parent.iterdir()):
        if source.suffix in {'.sh', '.php', '.js'} and not source.name.startswith('test-'):
            copy(source, destination, 'bin/' + source.name)
    (destination / 'RELEASE').write_text(RELEASE + '\n')
    for path in [destination, *destination.rglob('*')]:
        path.chmod(0o755 if path.is_dir() else 0o644)
    files = sorted(path for path in destination.rglob('*') if path.is_file())
    (destination / 'SHA256SUMS').write_text(''.join(
        f'{sha(path.read_bytes())}  {path.relative_to(destination).as_posix()}\n' for path in files
    ))
    (destination / 'SHA256SUMS').chmod(0o644)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('baseline', type=Path, help='Isolated original phpVMS tree matching the handoff hashes')
    parser.add_argument('output', type=Path, help='New empty output directory')
    parser.add_argument('--prior-staging', type=Path, help='Optional previously reviewed staging ZIP for its module hashes')
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    build(args.baseline.resolve(), args.output.resolve(), args.prior_staging)
    print(args.output.resolve())
