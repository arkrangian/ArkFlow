"""PAR-01 · 구문 트리와 컴파일 가능 여부만 확인하는 단명 프로세스."""
import ast
import ctypes as ct
import sys


def limit_memory():
    # 고정 x64 런타임의 JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    class Basic(ct.Structure):
        _fields_ = [("times", ct.c_int64 * 2), ("flags", ct.c_uint32),
                    ("working", ct.c_size_t * 2), ("active", ct.c_uint32),
                    ("affinity", ct.c_size_t), ("priority", ct.c_uint32 * 2)]

    class Extended(ct.Structure):
        _fields_ = [("basic", Basic), ("io", ct.c_uint64 * 6),
                    ("process_memory", ct.c_size_t), ("other", ct.c_size_t * 3)]

    kernel = ct.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.restype = ct.c_void_p
    job = ct.c_void_p(kernel.CreateJobObjectW(None, None))
    info = Extended()
    info.basic.flags = 0x100
    info.process_memory = 192 << 20
    if not (job.value and kernel.SetInformationJobObject(job, 9, ct.byref(info), ct.sizeof(info))
            and kernel.AssignProcessToJobObject(job, ct.c_void_p(-1))):
        sys.exit(3)


if __name__ == "__main__":
    if sys.version_info[:3] != (3, 14, 11):
        sys.exit(3)
    limit_memory()
    try:
        tree = ast.parse(sys.stdin.buffer.read((1 << 20) + 1).decode("utf-8"), "<input>", "exec")
        compile(tree, "<input>", "exec", dont_inherit=True)
    except (ValueError, SyntaxError, RecursionError, OverflowError, MemoryError) as exc:
        print(getattr(exc, "lineno", 1) or 1, getattr(exc, "offset", 1) or 1)
        sys.exit(2)
    sys.stdout.buffer.write(b"ok")
