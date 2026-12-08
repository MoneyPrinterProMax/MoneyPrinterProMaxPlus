import { ChevronDown } from "lucide-react";
import { useMemo, useState } from "react";
import { AppDropdown } from "../../components/ui/AppDropdown";
import { AppInput } from "../../components/ui/AppInput";
import { AppToggle } from "../../components/ui/AppToggle";
import type { CatalogsResponse, JsonSchemaProperty, TaskVideoPayload } from "../../shared/api";
import { KNOWN_VIDEO_FIELDS } from "./utils/videoParamsDraft";

interface AdvancedSchemaFieldsProps {
  title: string;
  schema?: CatalogsResponse["task_video_schema"];
  params: TaskVideoPayload;
  onChange: (patch: Partial<TaskVideoPayload>) => void;
}

function resolveType(prop: JsonSchemaProperty): string {
  if (prop.type) return prop.type;
  if (prop.anyOf) {
    const nonNull = prop.anyOf.find((item) => item.type && item.type !== "null");
    if (nonNull?.type) return nonNull.type;
  }
  return "string";
}

function resolveEnumValues(
  prop: JsonSchemaProperty,
  defs?: Record<string, { enum?: unknown[] }>,
): string[] | null {
  if (Array.isArray(prop.enum)) {
    return prop.enum.map(String);
  }
  const ref = prop.$ref ?? prop.anyOf?.find((item) => item.$ref)?.$ref;
  if (ref && defs) {
    const name = ref.split("/").pop();
    const defEnum = name ? defs[name]?.enum : undefined;
    if (Array.isArray(defEnum)) {
      return defEnum.map(String);
    }
  }
  return null;
}

export function AdvancedSchemaFields({
  title,
  schema,
  params,
  onChange,
}: AdvancedSchemaFieldsProps) {
  const [open, setOpen] = useState(false);

  const extraEntries = useMemo(() => {
    const properties = schema?.properties ?? {};
    return Object.entries(properties).filter(([key]) => !KNOWN_VIDEO_FIELDS.has(key));
  }, [schema]);

  if (extraEntries.length === 0) return null;

  return (
    <div className="border-t border-border pt-3">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full items-center justify-between text-left text-[13px] font-medium text-foreground hover:text-accent-fg"
      >
        <span className="tabular-nums">
          {title} ({extraEntries.length})
        </span>
        <ChevronDown
          className={`size-4 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>
      {open && (
        <div className="mt-3 flex flex-col gap-3">
          {extraEntries.map(([key, prop]) => {
            const label = prop.title || key;
            const enumVals = resolveEnumValues(prop, schema?.$defs);
            const fieldType = resolveType(prop);
            const current = params[key] ?? prop.default ?? "";

            if (fieldType === "boolean") {
              return (
                <AppToggle
                  key={key}
                  checked={Boolean(current)}
                  label={label}
                  onChange={(next) => onChange({ [key]: next })}
                />
              );
            }
            if (enumVals && enumVals.length > 0) {
              return (
                <AppDropdown
                  key={key}
                  label={label}
                  searchable={false}
                  options={enumVals.map((val) => ({ label: val, value: val }))}
                  value={String(current)}
                  onChange={(next) => onChange({ [key]: next })}
                />
              );
            }
            if (fieldType === "integer" || fieldType === "number") {
              return (
                <AppInput
                  key={key}
                  type="number"
                  label={label}
                  value={String(current)}
                  min={prop.minimum}
                  max={prop.maximum}
                  onChange={(next) => {
                    const num =
                      fieldType === "integer" ? Number.parseInt(next, 10) : Number.parseFloat(next);
                    onChange({ [key]: Number.isFinite(num) ? num : 0 });
                  }}
                />
              );
            }
            return (
              <AppInput
                key={key}
                label={label}
                value={String(current)}
                onChange={(next) => onChange({ [key]: next })}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
