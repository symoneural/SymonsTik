"""Voice notes, transcribed on this machine with openai/whisper."""
import importlib
import importlib.util
import os
import tempfile
import threading

VOCAB = (
    "Yocto, BitBake, bbappend, recipe, meta layer, do_compile, do_install, sstate, "
    "SRC_URI, Scarthgap, Kirkstone, Blacksail, busybox, systemd, U-Boot, device tree."
)
_lock = threading.Lock()
_model = None
engine = "not loaded"


def available() -> bool:
    return importlib.util.find_spec("whisper") is not None


def _use_triton() -> str:
    """Route Whisper's log-mel step through the Triton kernel, after checking it on this GPU."""
    import torch

    transcribe = importlib.import_module("whisper.transcribe")
    audio = importlib.import_module("whisper.audio")
    reference = audio.log_mel_spectrogram
    if not torch.cuda.is_available():  # also true for AMD GPUs with a ROCm build of torch
        return "Whisper on CPU"
    try:
        from . import mel_kernel

        def log_mel(wave, n_mels=80, padding=0, device=None):
            if not torch.is_tensor(wave):
                if isinstance(wave, str):
                    wave = audio.load_audio(wave)
                wave = torch.from_numpy(wave)
            wave = torch.nn.functional.pad(wave.to("cuda", torch.float32), (0, padding))
            return mel_kernel.log_mel(wave, audio.mel_filters(wave.device, n_mels))

        probe = torch.randn(48_000, generator=torch.Generator().manual_seed(0)) * 0.1
        if not torch.allclose(log_mel(probe).cpu(), reference(probe), atol=1e-3):
            raise RuntimeError("the kernel's output doesn't match Whisper's")
        transcribe.log_mel_spectrogram = log_mel
        return "Whisper on GPU, Triton log-mel"
    except Exception as e:
        print(f"Triton kernel not used: {e}")
        return "Whisper on GPU, standard log-mel"


def transcribe(data: bytes) -> str:
    global _model, engine
    import torch
    import whisper

    with _lock:
        if _model is None:
            gpu = torch.cuda.is_available()
            engine = _use_triton()
            _model = whisper.load_model(os.environ.get("WHISPER_MODEL") or ("turbo" if gpu else "base"))
        with tempfile.NamedTemporaryFile(suffix=".audio") as f:
            f.write(data)
            f.flush()
            result = _model.transcribe(f.name, initial_prompt=VOCAB, fp16=torch.cuda.is_available())
    return result["text"].strip()
