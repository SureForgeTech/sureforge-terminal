import { cn } from "../../lib/utils";

interface SearchInputProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  clearButtonLabel?: string;
  className?: string;
}

export function SearchInput({
  value,
  onChange,
  placeholder = "Search",
  ariaLabel = placeholder,
  clearButtonLabel = "Clear search",
  className,
}: SearchInputProps) {
  return (
    <label className={cn("relative block", className)}>
      <input
        type="text"
        role="searchbox"
        aria-label={ariaLabel}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        className={cn("w-full rounded-control border border-slate-700 bg-slate-950/50 px-2 py-1.5 text-callout text-slate-100", value && "pr-12")}
      />
      {value ? (
        <button
          type="button"
          aria-label={clearButtonLabel}
          onClick={() => onChange("")}
          className="absolute right-2 top-1/2 -translate-y-1/2 rounded-control border border-slate-700 px-2 py-0.5 text-[10px] font-medium text-slate-300 transition hover:border-slate-500 hover:text-white"
        >
          Clear
        </button>
      ) : null}
    </label>
  );
}
