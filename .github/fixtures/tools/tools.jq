# A `download` entry of a plan, from one tool's description in hosts.json.
#
# `$name` is the name the plan gives the tool (it names the entry in the tool cache), `$binary` the executable in it,
# and `$digest` the sha256 to give, or null to give none. Used by the tools-download job of act-test.yml.
def download($name; $spec; $binary; $digest):
  {
    kind: "download",
    name: $name,
    version: $spec.version,
    format: "tar",
    url: $spec.url,
    binary: $binary
  }
  + (if $spec.subdirectory == null then {} else { subdirectory: $spec.subdirectory } end)
  + (if $digest == null then {} else { sha256: $digest } end);
