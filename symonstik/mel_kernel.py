"""Whisper's log-mel step as a Triton kernel (triton-lang/triton).

Fuses |STFT|^2 -> mel filterbank -> clamp -> log10 into one GPU kernel. Each program
computes one mel band for a block of frames. This is a small share of Whisper's total
time, so expect a tidy GPU path rather than a big speedup.
"""
import torch
import triton
import triton.language as tl

FREQ_BLOCK = 256  # n_fft // 2 + 1 = 201 bins, rounded up to a power of two
FRAME_BLOCK = 64


@triton.jit
def _logmel(
    stft_ptr, filters_ptr, out_ptr, n_freq, n_frames, s_freq, s_frame, s_mel,
    FREQ_BLOCK: tl.constexpr, FRAME_BLOCK: tl.constexpr,
):
    mel = tl.program_id(0)
    freqs = tl.arange(0, FREQ_BLOCK)
    frames = tl.program_id(1) * FRAME_BLOCK + tl.arange(0, FRAME_BLOCK)
    f_ok = freqs < n_freq
    t_ok = frames < n_frames

    weight = tl.load(filters_ptr + mel * s_mel + freqs, mask=f_ok, other=0.0)
    ptrs = stft_ptr + freqs[:, None] * s_freq + frames[None, :] * s_frame
    ok = f_ok[:, None] & t_ok[None, :]
    re = tl.load(ptrs, mask=ok, other=0.0)
    im = tl.load(ptrs + 1, mask=ok, other=0.0)

    energy = tl.sum(weight[:, None] * (re * re + im * im), axis=0)
    log10 = tl.log(tl.maximum(energy, 1e-10)) * 0.4342944819032518
    tl.store(out_ptr + mel * n_frames + frames, log10, mask=t_ok)


def log_mel(audio: torch.Tensor, filters: torch.Tensor) -> torch.Tensor:
    """Same result as whisper.audio.log_mel_spectrogram, for 1-D float32 audio."""
    window = torch.hann_window(400, device=audio.device)
    spec = torch.stft(audio, 400, 160, window=window, return_complex=True)[..., :-1]
    stft = torch.view_as_real(spec).contiguous()  # (freq, frame, re/im)
    filters = filters.contiguous()
    n_freq, n_frames, _ = stft.shape
    n_mels = filters.shape[0]
    if filters.shape[1] != n_freq or n_freq > FREQ_BLOCK:
        raise ValueError("unexpected filterbank shape")

    out = torch.empty((n_mels, n_frames), device=audio.device, dtype=torch.float32)
    _logmel[(n_mels, triton.cdiv(n_frames, FRAME_BLOCK))](
        stft, filters, out, n_freq, n_frames, stft.stride(0), stft.stride(1), filters.stride(0),
        FREQ_BLOCK=FREQ_BLOCK, FRAME_BLOCK=FRAME_BLOCK,
    )
    return (torch.maximum(out, out.max() - 8.0) + 4.0) / 4.0
