param(
    [string]$Tag = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location $RepoRoot

$dirtyUpstream = git diff upstream/main -- app/ webui/ desktop/ cli.py main.py pyproject.toml uv.lock .gitignore
if ($dirtyUpstream) {
    throw "Upstream files were modified. Resolve diff before syncing."
}

git fetch upstream --tags
if (git show-ref --verify --quiet refs/heads/upstream-main) {
    git branch -f upstream-main upstream/main
}

$targetRef = if ($Tag) { $Tag } else { "upstream/main" }
Write-Host "Merging $targetRef into current branch..."
git merge $targetRef

Write-Host "Syncing Python 3.12 lockfile..."
uv sync --frozen --python 3.12

Write-Host "Running Studio + Upstream packaging tests..."
uv run --python 3.12 pytest studio/backend/tests/test_studio_api.py test/services/test_packaging.py

Write-Host "Regenerating OpenAPI TypeScript types..."
pnpm --dir studio/web gen:api
Remove-Item "studio/web/openapi.tmp.json" -ErrorAction SilentlyContinue
pnpm --dir studio/web typecheck

Write-Host "Upstream catalog summary:"
uv run --python 3.12 python -c "from app.models.llm_provider import LLM_PROVIDER_REGISTRY; from app.models.schema import TaskVideoRequest; print('LLM providers:', len(LLM_PROVIDER_REGISTRY)); print('TaskVideoRequest fields:', len(TaskVideoRequest.model_fields))"
