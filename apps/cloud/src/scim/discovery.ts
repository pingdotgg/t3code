/** What the server says about itself, for a client that asks before it provisions. */
import { GROUP_ROLE_SCHEMA, GROUP_SCHEMA, MAX_RESULTS, USER_SCHEMA } from "./protocol.ts";

const attribute = (name: string, description: string, more: object = {}) => ({
  name,
  type: "string",
  multiValued: false,
  description,
  required: false,
  caseExact: false,
  mutability: "readWrite",
  returned: "default",
  uniqueness: "none",
  ...more,
});

export const describeService = (baseUrl: string) => {
  const meta = (resourceType: string, path: string) => ({
    resourceType,
    location: `${baseUrl}/${path}`,
  });
  const schema = (id: string, name: string, description: string, attributes: object[]) => ({
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:Schema"],
    id,
    name,
    description,
    attributes,
    meta: meta("Schema", `Schemas/${id}`),
  });
  const resourceType = (name: string, schemaId: string, more: object = {}) => ({
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"],
    id: name,
    name,
    endpoint: `/${name}s`,
    schema: schemaId,
    ...more,
    meta: meta("ResourceType", `ResourceTypes/${name}`),
  });
  const externalId = attribute("externalId", "The identifier in the directory.", {
    caseExact: true,
  });

  return {
    serviceProviderConfig: {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
      patch: { supported: true },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: MAX_RESULTS },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: false },
      authenticationSchemes: [
        {
          type: "oauthbearertoken",
          name: "OAuth Bearer Token",
          description: "A SCIM token created in the admin dashboard.",
          primary: true,
        },
      ],
      meta: meta("ServiceProviderConfig", "ServiceProviderConfig"),
    },
    resourceTypes: [
      resourceType("User", USER_SCHEMA),
      resourceType("Group", GROUP_SCHEMA, {
        schemaExtensions: [{ schema: GROUP_ROLE_SCHEMA, required: false }],
      }),
    ],
    schemas: [
      schema(USER_SCHEMA, "User", "An account", [
        attribute("userName", "The email address, which the account signs in with.", {
          required: true,
          uniqueness: "server",
        }),
        attribute("displayName", "The person's name."),
        attribute("name", "The parts of the person's name.", {
          type: "complex",
          subAttributes: [
            attribute("formatted", "The whole name."),
            attribute("givenName", "The first word of the name."),
            attribute("familyName", "The rest of the name."),
          ],
        }),
        attribute("emails", "The address in userName.", {
          type: "complex",
          multiValued: true,
          mutability: "readOnly",
          subAttributes: [
            attribute("value", "The address.", { mutability: "readOnly" }),
            attribute("type", "Always work.", { mutability: "readOnly" }),
            attribute("primary", "Always true.", { type: "boolean", mutability: "readOnly" }),
          ],
        }),
        externalId,
        attribute("active", "Whether the person has access.", { type: "boolean" }),
      ]),
      schema(GROUP_SCHEMA, "Group", "A group of an organization's members", [
        attribute("displayName", "The group's name.", { required: true, uniqueness: "server" }),
        externalId,
        attribute("members", "Who is in the group.", {
          type: "complex",
          multiValued: true,
          subAttributes: [
            attribute("value", "The id of a user.", { mutability: "immutable" }),
            attribute("display", "The user's name.", { mutability: "readOnly" }),
            attribute("type", "Always User.", { mutability: "immutable" }),
            attribute("$ref", "The user's address.", {
              type: "reference",
              referenceTypes: ["User"],
              mutability: "immutable",
            }),
          ],
        }),
      ]),
      schema(GROUP_ROLE_SCHEMA, "GroupRole", "What a group makes its members", [
        attribute("mappedRole", "The role of the group's members in the organization.", {
          canonicalValues: ["admin", "member", "viewer"],
        }),
      ]),
    ],
  };
};
