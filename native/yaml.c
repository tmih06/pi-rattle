#include <yaml.h>
#include <stdint.h>
#include <string.h>

typedef uint8_t (*receive_field)(void *, const unsigned char *, size_t,
    const unsigned char *, size_t, uint8_t);

uint8_t pi_yaml_fields(const unsigned char *input, size_t length, receive_field receive, void *state) {
    yaml_parser_t parser;
    yaml_document_t document;
    if (!yaml_parser_initialize(&parser)) return 0;
    yaml_parser_set_input_string(&parser, input, length);
    if (!yaml_parser_load(&parser, &document)) {
        yaml_parser_delete(&parser);
        return 0;
    }
    yaml_node_t *root = yaml_document_get_root_node(&document);
    uint8_t valid = 1;
    if (root && root->type == YAML_MAPPING_NODE) {
        for (yaml_node_pair_t *pair = root->data.mapping.pairs.start; pair < root->data.mapping.pairs.top; ++pair) {
            yaml_node_t *key = yaml_document_get_node(&document, pair->key);
            yaml_node_t *value = yaml_document_get_node(&document, pair->value);
            if (key->type != YAML_SCALAR_NODE || value->type != YAML_SCALAR_NODE) continue;
            if (!receive(state, key->data.scalar.value, key->data.scalar.length,
                value->data.scalar.value, value->data.scalar.length, value->data.scalar.style == YAML_PLAIN_SCALAR_STYLE)) {
                valid = 0;
                break;
            }
        }
    }
    yaml_document_delete(&document);
    if (valid && yaml_parser_load(&parser, &document)) {
        valid = yaml_document_get_root_node(&document) == NULL;
        yaml_document_delete(&document);
    } else {
        valid = 0;
    }
    yaml_parser_delete(&parser);
    return valid;
}
