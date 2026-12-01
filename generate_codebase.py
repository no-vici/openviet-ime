import os
from pathlib import Path

# Các thư mục rác, build tự động hoặc cấu hình IDE ẩn cần bỏ qua
IGNORE_DIRS = {
    ".git",
    ".aistudio",
    ".antigravity",
    ".vscode",
    ".idea",
    "node_modules",
    "web-ext-artifacts",
    "dist",
    "build",
    ".vite",
    "__pycache__",
    "references",  # Bỏ qua kho PDF/truyện mẫu dài trong docs/references/
    "assets",      # Bỏ qua thư mục icon
}

# Các tệp build tự động, trùng lặp hoặc không cần thiết
IGNORE_FILES = {
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    ".DS_Store",
    "content.bundle.js",  # Tệp esbuild tự sinh (trùng code với src/content/*)
    "options.bundle.js",  # Tệp esbuild tự sinh (trùng code với src/options/*)
    "manifest.json",      # Tệp copy tự động (đã có manifest.chrome.json & manifest.firefox.json)
    "vietnamese-words.js",
    "generate_codebase.py",
    "generate_openviet-ime_codebase_text.py",
    "openviet_ime_codebase.txt",
    ".env",
    ".env.example",
}

# Các định dạng mã nguồn và cấu hình cần lấy
ALLOWED_EXTENSIONS = {
    ".js",
    ".ts",
    ".mjs",
    ".cjs",
    ".json",
    ".html",
    ".css",
    ".md",
    ".sh",
    ".yml",
    ".yaml",
}


def is_ignored_dir(name: str) -> bool:
    return name in IGNORE_DIRS or name.startswith(".")


def build_directory_tree(root_dir: Path) -> str:
    lines = [f"{root_dir.name}/"]

    def walk(current_path: Path, prefix: str = ""):
        entries = sorted(
            [
                e
                for e in current_path.iterdir()
                if not (e.is_dir() and is_ignored_dir(e.name))
                and not (e.is_file() and (e.name in IGNORE_FILES or e.name.startswith(".")))
            ],
            key=lambda x: (x.is_file(), x.name.lower()),
        )
        for idx, entry in enumerate(entries):
            is_last = idx == len(entries) - 1
            connector = "└── " if is_last else "├── "
            lines.append(f"{prefix}{connector}{entry.name}")
            if entry.is_dir():
                extension = "    " if is_last else "│   "
                walk(entry, prefix + extension)

    walk(root_dir)
    return "\n".join(lines)


def generate_codebase_text(
    repo_path: str = ".",
    output_file: str = "openviet_ime_codebase.txt",
    include_docs: bool = False,
):
    root = Path(repo_path).resolve()
    out_path = root / output_file
    tree_str = build_directory_tree(root)

    included_files = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(
            d
            for d in dirnames
            if not is_ignored_dir(d) and (include_docs or d != "docs")
        )
        for filename in sorted(filenames):
            if (
                filename in IGNORE_FILES
                or filename == output_file
                or filename.startswith(".")
                or filename.endswith(".bundle.js")
            ):
                continue
            file_path = Path(dirpath) / filename
            if file_path.suffix.lower() not in ALLOWED_EXTENSIONS:
                continue
            included_files.append(file_path)

    with open(out_path, "w", encoding="utf-8") as out:
        out.write(f"# REPOSITORY: {root.name}\n\n")
        out.write("## DIRECTORY STRUCTURE\n```text\n")
        out.write(tree_str)
        out.write("\n```\n\n")
        out.write("## FILE CONTENTS\n\n")

        for fpath in included_files:
            rel_path = fpath.relative_to(root)
            lang = fpath.suffix.lstrip(".")
            try:
                content = fpath.read_text(encoding="utf-8")
            except UnicodeDecodeError:
                continue

            out.write(f"### `{rel_path}`\n")
            out.write(f"```{lang}\n")
            out.write(content)
            if not content.endswith("\n"):
                out.write("\n")
            out.write("```\n\n")

    size_kb = out_path.stat().st_size / 1024
    print(f"Đã xuất {len(included_files)} tệp vào: {out_path} ({size_kb:.1f} KB)")


if __name__ == "__main__":
    # Đặt include_docs=True nếu bạn muốn xuất kèm các file markdown hướng dẫn trong docs/
    generate_codebase_text(include_docs=False)
