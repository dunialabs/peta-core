import { UriTemplate } from '@modelcontextprotocol/sdk/shared/uriTemplate.js';
import type { ServerContext } from './ServerContext.js';

export function findResourceName(context: ServerContext, uri: string): string | undefined {
  const resources = context.resources?.resources ?? context.cachedResources?.resources;
  const resource = resources?.find((item) => item.uri === uri);
  if (resource) return resource.name;

  const templates = context.resourceTemplates?.resourceTemplates ?? context.cachedResourceTemplates?.resourceTemplates ?? [];
  const literal = templates.find((item) => item.uriTemplate === uri);
  if (literal) return literal.name;

  let name: string | undefined;
  for (const template of templates) {
    try {
      if (!new UriTemplate(template.uriTemplate).match(uri)) continue;
    } catch {
      continue;
    }
    if (name !== undefined && name !== template.name) return undefined;
    name = template.name;
  }
  return name;
}
