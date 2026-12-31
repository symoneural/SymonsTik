"""Runs the Triton kernel in Triton's CPU interpreter and compares it with Whisper's own output."""
import os

os.environ["TRITON_INTERPRET"] = "1"  # must be set before triton is imported

import pytest

torch = pytest.importorskip("torch")
pytest.importorskip("triton")
audio = pytest.importorskip("whisper.audio")


@pytest.mark.parametrize("n_mels", [80, 128])
@pytest.mark.parametrize("samples", [1_600, 10_240, 48_123])
def test_matches_whisper(n_mels, samples):
    from symonstik.mel_kernel import log_mel

    t = torch.arange(samples) / 16_000
    wave = 0.3 * torch.sin(2 * torch.pi * 440 * t) + 0.01 * torch.randn(samples)
    ours = log_mel(wave, audio.mel_filters("cpu", n_mels))
    torch.testing.assert_close(ours, audio.log_mel_spectrogram(wave, n_mels), atol=1e-4, rtol=1e-4)
