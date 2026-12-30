"""Exercise artifact scanning without Git repositories or publication operations."""
import contextlib
import errno
import importlib.util
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

SCANNER = Path(__file__).resolve().parents[2] / 'scripts/check-publication.py'


class PublicationContentTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / 'dist'
        self.root.mkdir()
        spec = importlib.util.spec_from_file_location('publication_scanner', SCANNER)
        self.scanner = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.scanner)

    def put(self, name, data=b'Public artifact'):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def scan(self, root=None):
        return subprocess.run(
            [sys.executable, '-B', str(SCANNER), '--directory', str(root or self.root)],
            capture_output=True, text=True, check=False, timeout=10)

    def scan_in_process(self):
        output = io.StringIO()
        with mock.patch.object(sys, 'argv', ['check-publication.py', '--directory', str(self.root)]):
            with contextlib.redirect_stderr(output):
                status = self.scanner.main()
        return status, output.getvalue()

    def assert_redacted(self, output, *values):
        self.assertNotIn(str(self.temp.name), output)
        for value in values:
            self.assertNotIn(value, output)

    def test_clean_text_and_binary_assets(self):
        for name in ['index.html', 'assets/app.js', 'assets/style.css', 'image.png', 'codec.wasm', '.hidden']:
            self.put(name, b'\x00\xffPublic artifact\x80')
        result = self.scan()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout + result.stderr, '')

    def test_content_categories_are_rejected_and_values_redacted(self):
        cases = [
            ('local home path', b'/' + b'home/' + b'synthetic-person/private'),
            ('private key', b'-----BEGIN ' + b'PRIVATE KEY-----'),
            ('GitHub token', b'ghp_' + b'A' * 36),
            ('API token', b'sk-' + b'B' * 40),
            ('AWS access key', b'AKIA' + b'C' * 16),
            ('credential in URL', b'https://' + b'fixture:secret@invalid.example'),
        ]
        for category, value in cases:
            with self.subTest(category=category):
                self.put('asset.dat', b'Public\n' + value)
                result = self.scan()
                self.assertEqual(result.returncode, 1)
                self.assertIn(category, result.stderr)
                self.assertIn(':2', result.stderr)
                self.assert_redacted(result.stderr, value.decode())

    def test_binary_payloads_are_scanned_regardless_of_extension(self):
        value = b'ghp_' + b'D' * 36
        self.put('codec.wasm', b'\x00\xff\x80' + value + b'\x00')
        self.assertEqual(self.scan().returncode, 1)

    def test_private_artifact_paths_are_rejected(self):
        for name in ['.env', 'assets/.env.production', 'project-notes/note.md',
                     '.opencode/state.json', 'docs/superpowers/plan.md',
                     'audit-review-example.md', 'credentials.json']:
            with self.subTest(name=name):
                path = self.put(name)
                result = self.scan()
                self.assertEqual(result.returncode, 1)
                self.assertIn('private path', result.stderr)
                path.unlink()
                # Empty private directories are findings too; remove fixture parents.
                while path.parent != self.root:
                    path = path.parent
                    path.rmdir()

    def test_reviewed_environment_examples_are_allowed(self):
        self.put('.env.example')
        self.put('config/.env.production.example')
        self.assertEqual(self.scan().returncode, 0)

    def test_exact_synthetic_values_are_allowed(self):
        self.put('runtime.js', b'/' + b'home/web_user\nhttps://' + b'user:pass@example.com')
        self.assertEqual(self.scan().returncode, 0)

    def test_synthetic_exceptions_do_not_hide_another_match_in_the_same_file(self):
        self.put('runtime.js', b'/' + b'home/web_user\n/' + b'home/synthetic-person/private')
        result = self.scan()
        self.assertEqual(result.returncode, 1)
        self.assertIn('local home path', result.stderr)
        self.put('runtime.js', b'https://' + b'user:pass@example.com\nhttps://' + b'other:secret@invalid.example')
        self.assertEqual(self.scan().returncode, 1)

    def test_synthetic_lookalikes_are_not_exempt(self):
        for value in [b'/' + b'home/web_user/private',
                      b'https://' + b'user:pass@example.com.invalid']:
            self.put('runtime.js', value)
            self.assertEqual(self.scan().returncode, 1)

    def test_missing_root_fails_closed_without_printing_the_path(self):
        result = self.scan(self.root / 'missing')
        self.assertEqual(result.returncode, 2)
        self.assertIn('ENOENT', result.stderr)
        self.assert_redacted(result.stderr)

    def test_file_root_is_not_accepted_as_a_directory(self):
        result = self.scan(self.put('single.txt'))
        self.assertEqual(result.returncode, 2)

    def test_file_read_error_fails_closed_and_redacts_error_details(self):
        self.put('asset.js')
        error = PermissionError(errno.EACCES, 'sensitive error detail', str(self.root))
        with mock.patch.object(Path, 'read_bytes', side_effect=error):
            status, output = self.scan_in_process()
        self.assertEqual(status, 2)
        self.assertIn('read', output)
        self.assertIn('EACCES', output)
        self.assert_redacted(output, 'sensitive error detail')

    def test_directory_enumeration_error_fails_closed(self):
        self.put('nested/asset.js')
        scandir = os.scandir

        def denied(path):
            if Path(path) == self.root / 'nested':
                raise PermissionError(errno.EACCES, 'sensitive directory detail', str(path))
            return scandir(path)

        with mock.patch('os.scandir', side_effect=denied):
            status, output = self.scan_in_process()
        self.assertEqual(status, 2)
        self.assertIn('enumerat', output)
        self.assertIn('EACCES', output)
        self.assert_redacted(output, 'sensitive directory detail')

    def test_metadata_error_fails_closed(self):
        error = OSError(errno.EIO, 'sensitive metadata detail', str(self.root))
        with mock.patch.object(Path, 'lstat', side_effect=error):
            status, output = self.scan_in_process()
        self.assertEqual(status, 2)
        self.assertIn('EIO', output)
        self.assert_redacted(output, 'sensitive metadata detail')

    def test_file_directory_and_broken_symlinks_are_rejected(self):
        target = self.put('target.txt')
        for name, destination in [('file-link', target), ('directory-link', self.root),
                                  ('broken-link', self.root / 'missing')]:
            with self.subTest(name=name):
                link = self.root / name
                link.symlink_to(destination, target_is_directory=destination == self.root)
                result = self.scan()
                self.assertEqual(result.returncode, 1)
                self.assertIn('symlink', result.stderr)
                link.unlink()

    def test_symlink_root_is_rejected(self):
        link = self.root.parent / 'root-link'
        link.symlink_to(self.root, target_is_directory=True)
        result = self.scan(link)
        self.assertEqual(result.returncode, 1)
        self.assertIn('symlink', result.stderr)

    @unittest.skipUnless(hasattr(os, 'mkfifo'), 'named pipes are unavailable')
    def test_special_files_are_rejected_without_reading_them(self):
        os.mkfifo(self.root / 'pipe')
        self.assertEqual(self.scan().returncode, 1)

    def test_sensitive_filenames_are_not_echoed_in_diagnostics(self):
        name = 'ghp_' + 'E' * 36
        self.put(name, b'sk-' + b'F' * 40)
        result = self.scan()
        self.assertEqual(result.returncode, 1)
        self.assert_redacted(result.stderr, name, 'F' * 40)


if __name__ == '__main__':
    unittest.main()
